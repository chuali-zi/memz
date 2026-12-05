'use strict';
const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {once} = require('node:events');
const {pathToFileURL} = require('node:url');
const {killTree} = require('./sync_watch');
const execute = promisify(execFile);
const OFFICIAL_URL = 'https://github.com/CVEProject/cvelistV5.git';
const MARKER = '.memz-cve-source.json';
const markerContents = JSON.stringify({tool: 'memz-cvelist-cache', version: 1, remote: OFFICIAL_URL});
const CACHE_PREFIX = '.memz-cvelist-';
const OID = /^[a-f0-9]{40}$/;
const MAX_FILE = 64 * 1024 * 1024;
const CANDIDATE = 'refs/memz/candidate';
const BOOTSTRAP = 'refs/memz/bootstrap';
const CANDIDATE_SPEC = '+refs/heads/main:' + CANDIDATE;
const NO_HARD_LINKS = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

// Git writes carriage-return progress to stderr. Bound each record even when a
// remote sends a long or unterminated diagnostic; it never enters a report.
async function* gitProgressLines(stream) {
  let tail = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    const parts = chunk.split(/[\r\n]/);
    for (let i = 0; i < parts.length; i++) {
      if (tail !== null) tail = tail.length + parts[i].length <= 512 ? tail + parts[i] : null;
      if (i < parts.length - 1) {
        if (tail) yield tail;
        tail = '';
      }
    }
  }
  if (tail) yield tail;
}

function updateFetchCounts(line, counts) {
  // --progress and the C locale select Git's local index-pack counters. Ignore
  // sideband ("remote: ..."), rates alone, diagnostic text and repeated maxima.
  const match = /^(Receiving objects|Resolving deltas): +(\d{1,3})% \((\d{1,15})\/(\d{1,15})\)(.*)$/.exec(line.trimEnd());
  if (!match || Number(match[2]) > 100 || Number(match[3]) > Number(match[4])) return false;
  const receiving = match[1] === 'Receiving objects';
  const metrics = {[receiving ? 'received_objects' : 'resolved_deltas']: Number(match[3])};
  const tail = match[5];
  const completion = tail === ', done.' || (!receiving && /^, completed with \d+ local objects?\.$/.test(tail));
  if (tail && !completion) {
    const size = /^, (\d+(?:\.\d+)?) (bytes|KiB|MiB|GiB|TiB)(?: \| \d+(?:\.\d+)? (?:bytes|KiB|MiB|GiB|TiB)\/s)?(?:, done\.)?$/.exec(tail);
    if (!receiving || !size) return false;
    const units = {bytes: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4};
    metrics.received_bytes = Math.round(Number(size[1]) * units[size[2]]);
  }
  let advanced = false;
  for (const [key, value] of Object.entries(metrics)) {
    if (Number.isSafeInteger(value) && value > (counts[key] || 0)) {
      counts[key] = value;
      advanced = true;
    }
  }
  return advanced;
}

async function runGitTransfer(repo, args, {progress = () => {}, idleMs = 20 * 60_000,
  reportIntervalMs = 5000, launch = spawn, configPath} = {}) {
  const guarded = process.env.MEMZ_CVE_SYNC_GUARD_PID === String(process.ppid);
  // Even a few large blobs need a byte meter. The unpack-objects path for
  // small packs is otherwise silent across the entire network transfer.
  const config = configPath ? ['-c', 'include.path=' + configPath] : [];
  // Finish automatic object maintenance before releasing the managed fetch.
  // Older Git versions use gc.autoDetach for the same foreground behaviour.
  const child = launch('git', ['--no-replace-objects', ...config, '-c', 'fetch.unpackLimit=1',
    '-c', 'maintenance.autoDetach=false', '-c', 'gc.autoDetach=false', '-C', repo, ...args], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: !guarded && process.platform !== 'win32',
    env: {...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0', GIT_PROGRESS_DELAY: '0'}
  });
  let idleTimer, retryTimer, killing, failure, closed = false;
  child.on('error', () => { failure ||= 'SOURCE_GIT_FAILED'; });
  const completion = new Promise(resolve => child.once('close', code => { closed = true; resolve(code); }));
  async function terminate() {
    try { await killTree(child); }
    catch {
      if (closed || child.exitCode !== null || child.signalCode !== null) return;
      // Retain the source lock until the failed fetch actually exits.
      retryTimer = setTimeout(() => { killing = terminate(); }, 30_000);
      try { await progress({phase: 'fetch_cleanup_retry', retry_ms: 30_000}); } catch {}
    }
  }
  function stop(code) {
    failure ||= code;
    if (!guarded && !closed && !killing) killing = terminate();
  }
  function resetIdle() {
    if (guarded || failure) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop('SOURCE_FETCH_STALLED'), idleMs);
  }
  const cancel = () => stop('SOURCE_FETCH_INTERRUPTED');
  // Under the watcher, Git stays in the CLI's group. Its guardian observes
  // progress and owns cancellation of the entire group on a stall or exit.
  if (!guarded) {
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    resetIdle();
  }
  let code;
  try {
    const counts = {};
    let lastReported = -Infinity;
    try {
      for await (const line of gitProgressLines(child.stderr)) {
        if (failure || !updateFetchCounts(line, counts)) continue;
        resetIdle();
        const now = performance.now();
        if (now - lastReported >= reportIntervalMs) {
          lastReported = now;
          await progress({phase: 'fetching_source', ...counts});
        }
      }
    } catch { stop('SOURCE_GIT_FAILED'); }
    code = await completion;
    if (killing) await killing;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(retryTimer);
    if (!guarded) { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  }
  if (failure || code !== 0) throw new Error(failure || 'SOURCE_GIT_FAILED');
  return '';
}

async function shallowHead(repo) {
  const file = path.join(repo, 'shallow');
  let stat;
  try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.size !== 41) throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW');
  const content = await fs.readFile(file, 'utf8');
  if (!content.endsWith('\n') || !OID.test(content.slice(0, -1))) throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW');
  return content.slice(0, -1);
}

async function installPack(src, dst) {
  try { await fs.link(src, dst); }
  catch (error) {
    if (NO_HARD_LINKS.has(error.code)) return false;
    if (error.code !== 'EEXIST') throw error;
    // A retry can find an immutable hash-named pack installed in a prior run.
    const existing = await fs.lstat(dst, {bigint: true}), incoming = await fs.stat(src, {bigint: true});
    if (!existing.isFile() || existing.size !== incoming.size) throw new Error('SOURCE_BOOTSTRAP_PACK_CONFLICT');
    if (existing.dev !== incoming.dev || existing.ino !== incoming.ino) {
      async function digest(file) {
        const hash = crypto.createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return hash.digest('hex');
      }
      if (await digest(src) !== await digest(dst)) throw new Error('SOURCE_BOOTSTRAP_PACK_CONFLICT');
    }
  }
  return true;
}

async function publishBootstrap(repo, stage, head, options) {
  const shallow = await shallowHead(stage);
  if (shallow && shallow !== head) throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW');
  const packDir = path.join(stage, 'objects', 'pack'), dest = path.join(repo, 'objects', 'pack');
  const packs = (await fs.readdir(packDir)).filter(name => /^pack-[a-f0-9]{40}\.pack$/.test(name));
  if (!packs.length) throw new Error('SOURCE_BOOTSTRAP_PACK_MISSING');
  async function localFetch() {
    // Filesystems without hard links delegate local publication to Git. Only
    // this local copy can then hold the destination's native shallow.lock.
    await runGitTransfer(repo, ['fetch', '--progress', '--no-tags', '--no-auto-maintenance', '--update-shallow',
      pathToFileURL(stage).href, '+' + CANDIDATE + ':' + CANDIDATE], options);
    await runGit(repo, ['update-ref', BOOTSTRAP, head]);
  }
  for (const pack of packs) {
    // Install the index last so readers see only a complete pack.
    for (const name of [pack, pack.slice(0, -5) + '.idx']) {
      if (!await installPack(path.join(packDir, name), path.join(dest, name))) return localFetch();
    }
  }
  await runGit(repo, ['cat-file', '-e', head + '^{commit}']);
  await runGit(repo, ['update-ref', BOOTSTRAP, head]);
  if (shallow) {
    try { await fs.link(path.join(stage, 'shallow'), path.join(repo, 'shallow')); }
    catch (error) {
      if (NO_HARD_LINKS.has(error.code)) return localFetch();
      if (error.code !== 'EEXIST' || await shallowHead(repo) !== shallow) throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW');
    }
  }
  await runGit(repo, ['update-ref', CANDIDATE, head]);
}

async function runGitFetch(repo, args, options = {}) {
  if (!args.includes('--depth=1') || !args.includes(CANDIDATE_SPEC)) return runGitTransfer(repo, args, options);
  // A killed depth fetch leaves shallow.lock in the working Git directory.
  // Isolate that long operation. The canonical cache receives only completed
  // objects and an atomic shallow boundary, without holding shallow.lock.
  const existing = await shallowHead(repo);
  if (existing) {
    // Interrupted between local publication and the trusted upstream update.
    // Prove the boundary belongs to the installed bootstrap, then fetch HEAD
    // normally and verify ancestry; an old boundary is never overwritten.
    let receipt, hasBootstrap;
    try {
      const listing = await runGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)', BOOTSTRAP, CANDIDATE]);
      const refs = new Map(listing.trim().split('\n').map(line => line.trim().split(' ')));
      hasBootstrap = refs.has(BOOTSTRAP);
      receipt = refs.get(BOOTSTRAP) ?? refs.get(CANDIDATE); // Pre-bootstrap layout had only candidate.
      await runGit(repo, ['cat-file', '-e', existing + '^{commit}']);
    }
    catch { throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW'); }
    if (receipt !== existing) throw new Error('SOURCE_BOOTSTRAP_REQUIRES_REVIEW');
    if (!hasBootstrap) await runGit(repo, ['update-ref', BOOTSTRAP, existing, '0'.repeat(40)]);
    await runGitTransfer(repo, args.filter(arg => arg !== '--depth=1'), options);
    await runGit(repo, ['merge-base', '--is-ancestor', existing, CANDIDATE]);
    return '';
  }
  const stage = await fs.mkdtemp(path.join(path.resolve(repo), '.memz-fetch-'));
  const original = await fs.lstat(stage, {bigint: true});
  try {
    await runGit(stage, ['init', '--bare', '--template=']);
    // Use the already-checked origin (and its transfer configuration). Network
    // writes, temporary packs and shallow.lock belong to this attempt alone.
    await runGitTransfer(stage, ['fetch', '--no-auto-maintenance', ...args.slice(1)],
      {...options, configPath: path.resolve(repo, 'config')});
    const head = (await runGit(stage, ['rev-parse', '--verify', CANDIDATE + '^{commit}'])).trim();
    if (!OID.test(head)) throw new Error('INVALID_SOURCE_COMMIT');
    await publishBootstrap(repo, stage, head, options);
    return '';
  } finally {
    const current = await fs.lstat(stage, {bigint: true});
    if (!current.isDirectory() || current.ino !== original.ino || current.dev !== original.dev) {
      throw new Error('SOURCE_BOOTSTRAP_DIR_CHANGED');
    }
    await fs.rm(stage, {recursive: true});
  }
}

async function runGit(repo, args, {network = false, progress} = {}) {
  if (network) return runGitFetch(repo, args, {progress});
  try {
    return (await execute('git', ['--no-replace-objects', '-C', repo, ...args], {
      encoding: 'utf8', windowsHide: true, timeout: 120000,
      maxBuffer: 256 * 1024 * 1024,
      env: {...process.env, GIT_TERMINAL_PROMPT: '0'}
    })).stdout;
  } catch { throw new Error('SOURCE_GIT_FAILED'); }
}
async function noSymlinkAncestors(target) {
  let current = path.resolve(target);
  for (;;) {
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('SOURCE_SYMLINK_REFUSED'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
async function markerValue(repo) {
  try {
    const file = path.join(repo, MARKER), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error();
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (value.tool !== 'memz-cvelist-cache' || value.version !== 1 || value.remote !== OFFICIAL_URL) throw new Error();
  } catch { throw new Error('UNOWNED_SOURCE_CACHE'); }
}
async function resolveCacheEntry(entry) {
  let stat;
  try { stat = await fs.lstat(entry); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (stat.isSymbolicLink()) throw new Error('SOURCE_SYMLINK_REFUSED');
  if (stat.isDirectory()) return entry; // Original directory layout; checked by markerValue.
  if (!stat.isFile() || stat.size > 128) throw new Error('UNOWNED_SOURCE_CACHE');
  const content = await fs.readFile(entry, 'utf8');
  const match = /^gitdir: \.\/(\.memz-cvelist-[A-Za-z0-9]{6,64})\n$/.exec(content);
  if (!match || match[0] !== content) throw new Error('UNOWNED_SOURCE_CACHE');
  const repo = path.join(path.dirname(entry), match[1]);
  await noSymlinkAncestors(repo);
  // A dangling pointer is an existing entry, never permission to overwrite it.
  try { if (!(await fs.lstat(repo)).isDirectory()) throw new Error(); }
  catch { throw new Error('UNOWNED_SOURCE_CACHE'); }
  return repo;
}

async function createLegacyCache(entry, progress) {
  await progress({phase: 'initializing_cache_legacy'});
  try { await fs.mkdir(entry); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const winner = await resolveCacheEntry(entry);
    if (!winner) throw new Error('SOURCE_CACHE_ATOMIC_PUBLISH_FAILED');
    return winner;
  }
  // This compatibility path cannot recover a crash before the marker write.
  // Only a successful exclusive mkdir authorizes adding the ownership marker.
  await fs.writeFile(path.join(entry, MARKER), markerContents, {flag: 'wx', mode: 0o600});
  return entry;
}

async function publishCacheEntry(entry, progress) {
  const parent = path.dirname(entry);
  await fs.mkdir(parent, {recursive: true});
  await noSymlinkAncestors(parent);
  const repo = await fs.mkdtemp(path.join(parent, CACHE_PREFIX));
  const marker = path.join(repo, MARKER), pointer = path.join(repo, '.memz-gitfile');
  const created = [];
  let published = false;
  async function writeNew(file, text) {
    const handle = await fs.open(file, 'wx', 0o600);
    created.push(file);
    try { await handle.writeFile(text); }
    finally { await handle.close(); }
  }
  try {
    await writeNew(marker, markerContents);
    await writeNew(pointer, 'gitdir: ./' + path.basename(repo) + '\n');
    // link publishes a complete Git-compatible file or leaves the destination
    // untouched. In particular, POSIX rename could replace an unrelated empty directory.
    try { await fs.link(pointer, entry); }
    catch (error) {
      const winner = await resolveCacheEntry(entry);
      if (winner) return winner;
      if (NO_HARD_LINKS.has(error.code)) {
        return await createLegacyCache(entry, progress);
      }
      throw new Error('SOURCE_CACHE_ATOMIC_PUBLISH_FAILED');
    }
    published = true;
    return repo;
  } finally {
    // Only remove file names we created exclusively in this invocation's
    // private directory. Unpublished directories left by a crash are ignored.
    for (const file of created) {
      if (!published || file !== marker) await fs.unlink(file);
    }
    if (!published) await fs.rmdir(repo);
  }
}
// The caller holds the database source lock across cache preparation and import.
// gitRunner is an injectable process boundary for offline tests, never a CLI option.
async function prepareSourceInner(cacheRoot, {progress = () => {}, gitRunner = runGit, fetch: fetchEnabled = true} = {}) {
  if (!cacheRoot || typeof cacheRoot !== 'string') throw new Error('INVALID_SOURCE_CACHE');
  const entry = path.join(path.resolve(cacheRoot), 'cvelist.git');
  await noSymlinkAncestors(entry);
  let repo = await resolveCacheEntry(entry);
  if (!repo) {
    if (!fetchEnabled) throw new Error('SOURCE_CACHE_FETCH_REQUIRED');
    repo = await publishCacheEntry(entry, progress);
  }
  await markerValue(repo);
  // A marked directory may be left behind by interruption before git init/remote add.
  let configured = false;
  try {
    const config = await fs.lstat(path.join(repo, 'config'));
    if (config.isSymbolicLink()) throw new Error('SOURCE_SYMLINK_REFUSED');
    configured = config.isFile();
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!configured) {
    if (!fetchEnabled) throw new Error('SOURCE_CACHE_FETCH_REQUIRED');
    await gitRunner(repo, ['init', '--bare']);
  }
  if ((await gitRunner(repo, ['rev-parse', '--is-bare-repository'])).trim() !== 'true') throw new Error('INVALID_SOURCE_CACHE');
  const remotes = (await gitRunner(repo, ['remote'])).trim();
  if (!remotes) {
    if (!fetchEnabled) throw new Error('SOURCE_CACHE_FETCH_REQUIRED');
    await gitRunner(repo, ['remote', 'add', 'origin', OFFICIAL_URL]);
  }
  else if (remotes !== 'origin') throw new Error('UNEXPECTED_SOURCE_REMOTE');
  const urls = (await gitRunner(repo, ['remote', 'get-url', '--all', 'origin'])).trim().split(/\r?\n/);
  if (urls.length !== 1 || urls[0] !== OFFICIAL_URL) throw new Error('UNEXPECTED_SOURCE_REMOTE');
  let previous;
  try { previous = (await gitRunner(repo, ['rev-parse', '--verify', 'refs/memz/upstream'])).trim(); }
  catch (error) { if (error.message !== 'SOURCE_GIT_FAILED') throw error; }
  if (previous && !OID.test(previous)) throw new Error('INVALID_SOURCE_COMMIT');
  if (!fetchEnabled) {
    if (!previous) throw new Error('SOURCE_CACHE_FETCH_REQUIRED');
    return {repo, commit: previous};
  }
  await progress({phase: 'fetching_source'});
  // Only this disposable candidate ref may be replaced. The trusted upstream
  // remains unchanged until ancestry succeeds and update-ref atomically publishes it.
  await gitRunner(repo, ['fetch', '--progress', '--no-tags', ...(previous ? [] : ['--depth=1']), 'origin',
    '+refs/heads/main:refs/memz/candidate'], {network: true, progress});
  const commit = (await gitRunner(repo, ['rev-parse', '--verify', 'refs/memz/candidate^{commit}'])).trim();
  if (!OID.test(commit)) throw new Error('INVALID_SOURCE_COMMIT');
  // Fetching into a non-head ref is not itself proof against an upstream rewrite.
  if (previous) await gitRunner(repo, ['merge-base', '--is-ancestor', previous, commit]);
  await gitRunner(repo, ['update-ref', 'refs/memz/upstream', commit, previous || '0'.repeat(40)]);
  await progress({phase: 'source_ready', commit});
  return {repo, commit};
}
async function prepareSource(cacheRoot, options = {}) {
  try { return await prepareSourceInner(cacheRoot, options); }
  catch (error) {
    if (/^[A-Z][A-Z_0-9]{0,63}$/.test(error.message)) throw error;
    throw new Error('SOURCE_CACHE_FAILED');
  }
}
function cvePath(file) {
  const match = /^cves\/(\d{4})\/(\d+xxx)\/(CVE-(\d{4})-(\d{4,}))\.json$/.exec(file);
  if (!match) return null;
  if (match[1] !== match[4] || match[2] !== `${match[5].slice(0, -3)}xxx`) throw new Error('INVALID_SOURCE_PATH');
  return match[3];
}
// UTF-8 JSON of [{path,oid,cveId}, ...], sorted by UTF-8 path bytes;
// object properties have exactly this order and no whitespace/newline.
function hashInventory(entries) {
  const ordered = entries.map(entry => ({path: entry.path, oid: entry.oid, cveId: entry.cveId}))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}
async function enumerateSource(repo, commit, {baseCommit} = {}) {
  if (!OID.test(commit) || (baseCommit && !OID.test(baseCommit))) throw new Error('INVALID_SOURCE_COMMIT');
  if (baseCommit) await runGit(repo, ['merge-base', '--is-ancestor', baseCommit, commit]);
  const stamp = await runGit(repo, ['show', '-s', '--no-notes', '--no-show-signature', '--format=%cI', commit, '--']);
  const commitTime = Date.parse(stamp.trim());
  if (!Number.isFinite(commitTime)) throw new Error('INVALID_SOURCE_COMMIT_TIME');
  const upstreamCommittedAt = new Date(commitTime).toISOString();
  const tree = await runGit(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', 'cves']);
  const entries = [], seen = new Set();
  for (const line of tree.split('\0')) {
    if (!line) continue;
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (!match) throw new Error('INVALID_SOURCE_TREE');
    const cveId = cvePath(match[4]);
    if (!cveId) continue;
    if (match[1] !== '100644' || match[2] !== 'blob') throw new Error('SOURCE_SYMLINK_REFUSED');
    if (seen.has(cveId)) throw new Error('DUPLICATE_SOURCE_CVE');
    seen.add(cveId); entries.push({path: match[4], oid: match[3], cveId});
  }
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  if (!entries.length) throw new Error('NO_SOURCE_FILES');
  const inventoryHash = hashInventory(entries);
  if (!baseCommit) return {entries, inventoryHash, upstreamCommittedAt, total: entries.length, deleted: []};
  const diff = (await runGit(repo, ['diff', '--no-renames', '--name-status', '-z', '--diff-filter=ACMTD', baseCommit, commit, '--', 'cves'])).split('\0');
  if (diff.at(-1) === '') diff.pop();
  const changed = new Set(), deleted = [];
  if (diff.length % 2) throw new Error('INVALID_SOURCE_DIFF');
  for (let i = 0; i < diff.length; i += 2) {
    if (!/^[ACMTD]$/.test(diff[i])) throw new Error('INVALID_SOURCE_DIFF');
    if (!cvePath(diff[i + 1])) continue;
    if (diff[i] === 'D') deleted.push(diff[i + 1]); else changed.add(diff[i + 1]);
  }
  deleted.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return {entries: entries.filter(entry => changed.has(entry.path)), inventoryHash, upstreamCommittedAt, total: entries.length, deleted};
}
class PipeReader {
  constructor(stream) { this.iterator = stream[Symbol.asyncIterator](); this.buffer = Buffer.alloc(0); this.offset = 0; }
  async available() {
    if (this.offset < this.buffer.length) return;
    const next = await this.iterator.next();
    if (next.done) throw new Error('SOURCE_GIT_FAILED');
    this.buffer = next.value; this.offset = 0;
  }
  async line() {
    const chunks = []; let length = 0;
    for (;;) {
      await this.available();
      const end = this.buffer.indexOf(10, this.offset), stop = end < 0 ? this.buffer.length : end;
      const part = this.buffer.subarray(this.offset, stop); length += part.length;
      if (length > 256) throw new Error('INVALID_SOURCE_OBJECT');
      chunks.push(part); this.offset = stop + (end < 0 ? 0 : 1);
      if (end >= 0) return Buffer.concat(chunks).toString('ascii');
    }
  }
  async bytes(size) {
    const result = Buffer.allocUnsafe(size); let written = 0;
    while (written < size) {
      await this.available();
      const count = Math.min(size - written, this.buffer.length - this.offset);
      this.buffer.copy(result, written, this.offset, this.offset + count);
      written += count; this.offset += count;
    }
    return result;
  }
}
async function* readSourceEntries(repo, entries) {
  const child = spawn('git', ['--no-replace-objects', '-C', repo, 'cat-file', '--batch'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, GIT_TERMINAL_PROMPT: '0'}
  });
  let processError, closed = false, timer;
  child.on('error', () => { processError = new Error('SOURCE_GIT_FAILED'); });
  child.stdin.on('error', () => { processError = new Error('SOURCE_GIT_FAILED'); });
  child.stderr.resume();
  const completion = new Promise(resolve => child.once('close', code => { closed = true; resolve(code); }));
  const reader = new PipeReader(child.stdout);
  try {
    for (const entry of entries) {
      if (!entry || !OID.test(entry.oid) || !cvePath(entry.path) || cvePath(entry.path) !== entry.cveId) throw new Error('INVALID_SOURCE_ENTRY');
      timer = setTimeout(() => { processError = new Error('SOURCE_GIT_FAILED'); child.kill(); }, 120000); timer.unref();
      if (processError) throw processError;
      if (!child.stdin.write(`${entry.oid}\n`)) await once(child.stdin, 'drain');
      const header = /^([a-f0-9]{40}) blob (0|[1-9]\d*)$/.exec(await reader.line());
      if (!header || header[1] !== entry.oid) throw new Error('INVALID_SOURCE_OBJECT');
      const size = Number(header[2]);
      if (!Number.isSafeInteger(size) || size > MAX_FILE) throw new Error('SOURCE_TOO_LARGE');
      const data = await reader.bytes(size);
      if ((await reader.bytes(1))[0] !== 10) throw new Error('INVALID_SOURCE_OBJECT');
      let raw; try { raw = JSON.parse(data.toString('utf8')); } catch { throw new Error('INVALID_SOURCE_FILE'); }
      if (!raw || raw.cveMetadata?.cveId !== entry.cveId) throw new Error('SOURCE_CVE_ID_MISMATCH');
      clearTimeout(timer); timer = undefined;
      yield {entry, raw};
    }
    child.stdin.end();
    if (await completion !== 0 || processError) throw new Error('SOURCE_GIT_FAILED');
  } catch (error) {
    if (/^[A-Z][A-Z_0-9]{0,63}$/.test(error.message)) throw error;
    throw new Error('SOURCE_GIT_FAILED');
  } finally {
    clearTimeout(timer);
    if (!closed) {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.kill();
    }
    await completion;
  }
}
module.exports = {prepareSource, enumerateSource, readSourceEntries, hashInventory, runGitFetch};
