'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');
const {once} = require('node:events');
const {promisify} = require('node:util');
const exec = promisify(execFile);
const {prepareSource, enumerateSource, readSourceEntries, hashInventory} = require('../git-source');
const official = 'https://github.com/CVEProject/cvelistV5.git';
const marker = JSON.stringify({tool: 'memz-cvelist-cache', version: 1, remote: official});
const p1 = 'cves/2099/10xxx/CVE-2099-10001.json';
const p2 = 'cves/2099/20xxx/CVE-2099-20001.json';
async function git(repo, args) {
  return (await exec('git', ['-c', 'maintenance.auto=false', '-C', repo, ...(args[0] === 'init' ? [] : ['--git-dir', repo, '--work-tree', repo]), ...args], {windowsHide: true, env: {...process.env,
    GIT_AUTHOR_NAME: 'Synthetic fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid'}})).stdout.trim();
}
async function fixture(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'memz-cve-git-'));
  t.after(() => fs.rm(repo, {recursive: true, force: true}));
  await git(repo, ['init', '--bare']);
  return repo;
}
async function write(repo, file, value) {
  await fs.mkdir(path.dirname(path.join(repo, file)), {recursive: true});
  await fs.writeFile(path.join(repo, file), typeof value === 'string' ? value : JSON.stringify(value));
}
async function commit(repo) { await git(repo, ['add', '-A', '--', 'cves']); await git(repo, ['commit', '-m', 'synthetic fixture']); return git(repo, ['rev-parse', 'HEAD']); }
function raw(id, extra = '') { return {dataType: 'CVE_RECORD', dataVersion: '5.2', cveMetadata: {cveId: id, state: 'PUBLISHED'}, extra}; }
async function collect(repo, entries) { const found = []; for await (const value of readSourceEntries(repo, entries)) found.push(value); return found; }

test('pinned inventory and batch reader ignore dirty worktree, preserve large/Unicode JSON and stable hashes', async t => {
  const repo = await fixture(t);
  await write(repo, p2, raw('CVE-2099-20001', '来源证据'.repeat(60000)));
  await write(repo, p1, raw('CVE-2099-10001'));
  await write(repo, 'cves/delta.json', {ignored: true});
  const head = await commit(repo);
  await write(repo, p1, raw('CVE-2099-99999'));
  const all = await enumerateSource(repo, head);
  const commitSeconds = Number(await git(repo, ['log', '-1', '--format=%ct', head]));
  assert.equal(all.upstreamCommittedAt, new Date(commitSeconds * 1000).toISOString());
  assert.equal(all.total, 2); assert.deepEqual(all.entries.map(e => e.path), [p1, p2]);
  assert.equal(all.inventoryHash, hashInventory([...all.entries].reverse()));
  assert.equal(all.inventoryHash, hashInventory(all.entries.map(e => ({cveId: e.cveId, oid: e.oid, path: e.path, ignored: 1}))));
  const found = await collect(repo, all.entries);
  assert.equal(found[0].raw.cveMetadata.cveId, 'CVE-2099-10001');
  assert.equal(found[1].raw.extra, '来源证据'.repeat(60000));
  // Consumer cancellation closes the long-lived child and a following reader still works.
  for await (const value of readSourceEntries(repo, all.entries)) { assert.equal(value.entry.path, p1); break; }
  assert.equal((await collect(repo, all.entries)).length, 2);
});

test('incremental inventory keeps whole-target count/hash and explicitly reports deletions and ancestry gaps', async t => {
  const repo = await fixture(t);
  await write(repo, p1, raw('CVE-2099-10001')); const base = await commit(repo);
  await write(repo, p2, raw('CVE-2099-20001')); const head = await commit(repo);
  const delta = await enumerateSource(repo, head, {baseCommit: base});
  assert.equal(delta.total, 2); assert.deepEqual(delta.entries.map(e => e.path), [p2]);
  assert.equal(delta.inventoryHash, (await enumerateSource(repo, head)).inventoryHash);
  const same = await enumerateSource(repo, head, {baseCommit: head});
  assert.equal(same.entries.length, 0); assert.equal(same.total, 2);
  await fs.unlink(path.join(repo, p1)); const removed = await commit(repo);
  assert.deepEqual((await enumerateSource(repo, removed, {baseCommit: head})).deleted, [p1]);
  await assert.rejects(enumerateSource(repo, base, {baseCommit: removed}), /SOURCE_GIT_FAILED/);
});

test('CVE blobs reject invalid JSON, ID mismatches, missing objects and untrusted entry paths', async t => {
  const repo = await fixture(t);
  await write(repo, p1, '{broken'); let head = await commit(repo);
  let inventory = await enumerateSource(repo, head);
  await assert.rejects(collect(repo, inventory.entries), /INVALID_SOURCE_FILE/);
  await write(repo, p1, raw('CVE-2099-10002')); head = await commit(repo);
  inventory = await enumerateSource(repo, head);
  await assert.rejects(collect(repo, inventory.entries), /SOURCE_CVE_ID_MISMATCH/);
  await assert.rejects(collect(repo, [{...inventory.entries[0], oid: '0'.repeat(40)}]), /INVALID_SOURCE_OBJECT/);
  await assert.rejects(collect(repo, [{...inventory.entries[0], path: '../CVE-2099-10001.json'}]), /INVALID_SOURCE_ENTRY/);
  await assert.rejects(collect(repo, [{...inventory.entries[0], path: '../file.json', cveId: null}]), /INVALID_SOURCE_ENTRY/);
  await assert.rejects(enumerateSource(repo, '--all'), /INVALID_SOURCE_COMMIT/);
});

test('git symlink mode and inconsistent CVE bucket paths are refused', async t => {
  const repo = await fixture(t);
  await write(repo, p1, raw('CVE-2099-10001')); await commit(repo);
  const oid = await git(repo, ['rev-parse', `HEAD:${p1}`]);
  await git(repo, ['update-index', '--cacheinfo', `120000,${oid},${p1}`]);
  await git(repo, ['commit', '-m', 'synthetic symbolic link mode']);
  await assert.rejects(enumerateSource(repo, await git(repo, ['rev-parse', 'HEAD'])), /SOURCE_SYMLINK_REFUSED/);
  // Restore from a committed regular blob and add an invalid bucket without filesystem symlinks.
  await git(repo, ['update-index', '--cacheinfo', `100644,${oid},${p1}`]);
  await write(repo, 'cves/2099/99xxx/CVE-2099-10001.json', raw('CVE-2099-10001'));
  const head = await commit(repo);
  await assert.rejects(enumerateSource(repo, head), /INVALID_SOURCE_PATH/);
});

test('prepare cache refuses unrelated repositories and offline misses without creating directories', async t => {
  const root = await fixture(t);
  await assert.rejects(prepareSource(path.join(root, 'absent'), {fetch: false}), /SOURCE_CACHE_FETCH_REQUIRED/);
  await assert.rejects(fs.stat(path.join(root, 'absent')), {code: 'ENOENT'});
  await fs.mkdir(path.join(root, 'cvelist.git'));
  await assert.rejects(prepareSource(root), /UNOWNED_SOURCE_CACHE/);
});

// Pause a real process at a filesystem boundary. Its Git runner always stops
// before doing any work, including network requests.
async function pausedCreator(t, root, step) {
  const program = `
    const [source, root, step] = process.argv.slice(1);
    const fs = require('node:fs/promises');
    const pause = () => new Promise(resolve => {
      process.once('message', resolve);
      process.send({paused: true});
    });
    if (step === 'allocated') {
      const create = fs.mkdtemp;
      fs.mkdtemp = async (...args) => { const dir = await create(...args); await pause(); return dir; };
    } else if (step === 'publishing') {
      const link = fs.link;
      fs.link = async (...args) => { await pause(); return link(...args); };
    }
    let repo;
    async function gitRunner(dir) {
      repo = dir;
      if (step === 'published') await pause();
      throw new Error('TEST_GIT_BOUNDARY');
    }
    require(source).prepareSource(root, {gitRunner}).catch(error => {
      process.send({repo, error: error.message}, () => process.disconnect());
    });
  `;
  const child = spawn(process.execPath, ['-e', program, require.resolve('../git-source'), root, step],
    {stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true});
  const exited = once(child, 'close');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [notice] = await once(child, 'message', {signal: AbortSignal.timeout(8000)});
  assert.deepEqual(notice, {paused: true});
  return {
    async kill() { assert.ok(child.kill('SIGKILL')); await exited; },
    async resume() {
      const reply = once(child, 'message', {signal: AbortSignal.timeout(8000)});
      child.send('continue');
      const [message] = await reply;
      await exited;
      return message;
    }
  };
}

async function initializeOffline(root) {
  let repo;
  await assert.rejects(prepareSource(root, {gitRunner: async (dir, args) => {
    repo = dir;
    if (args[0] === 'fetch') throw new Error('OFFLINE_TEST');
    try { return (await exec('git', ['-C', dir, ...args], {windowsHide: true})).stdout; }
    catch { throw new Error('SOURCE_GIT_FAILED'); }
  }}), /OFFLINE_TEST/);
  return repo;
}

test('first cache creation survives process death before and after gitfile publication', async t => {
  const root = await fixture(t), entry = path.join(root, 'cvelist.git');
  await (await pausedCreator(t, root, 'allocated')).kill();
  await assert.rejects(fs.lstat(entry), {code: 'ENOENT'});
  await (await pausedCreator(t, root, 'publishing')).kill();
  await assert.rejects(fs.lstat(entry), {code: 'ENOENT'});
  await (await pausedCreator(t, root, 'published')).kill();
  assert.ok((await fs.lstat(entry)).isFile());
  const pointer = await fs.readFile(entry, 'utf8');
  assert.match(pointer, /^gitdir: \.\/\.memz-cvelist-[A-Za-z0-9]{6,64}\n$/);
  const target = path.join(root, pointer.slice('gitdir: ./'.length).trimEnd());
  assert.equal(await fs.readFile(path.join(target, '.memz-cve-source.json'), 'utf8'), marker);
  await assert.rejects(prepareSource(root, {fetch: false}), /SOURCE_CACHE_FETCH_REQUIRED/);
  assert.equal(await initializeOffline(root), target);
  // Native Git can open the new layout via the same public --git-dir path.
  const probe = await exec('git', ['-C', root, '--git-dir=./cvelist.git', 'rev-parse', '--is-bare-repository'], {windowsHide: true});
  assert.equal(probe.stdout.trim(), 'true');
});

test('two simultaneous first-time publishers converge on exactly one marked directory', async t => {
  const root = await fixture(t);
  const [first, second] = await Promise.all([pausedCreator(t, root, 'publishing'), pausedCreator(t, root, 'publishing')]);
  const [winner, other] = await Promise.all([first.resume(), second.resume()]);
  assert.equal(winner.error, 'TEST_GIT_BOUNDARY');
  assert.deepEqual(other, winner);
  assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('.memz-cvelist-')), [path.basename(winner.repo)]);
  assert.deepEqual(await fs.readdir(winner.repo), ['.memz-cve-source.json']);
});

test('a directory, file or link created just before publication keeps its identity and contents', async t => {
  for (const kind of ['directory', 'file', 'link']) await t.test(kind, async t => {
    const root = await fixture(t), entry = path.join(root, 'cvelist.git');
    const creator = await pausedCreator(t, root, 'publishing');
    const owner = path.join(root, 'owner-dir');
    if (kind === 'directory') await fs.mkdir(entry);
    if (kind === 'file') await fs.writeFile(entry, 'keep this', {flag: 'wx'});
    if (kind === 'link') { await fs.mkdir(owner); await fs.symlink(owner, entry, 'junction'); }
    const before = await fs.lstat(entry, {bigint: true});
    const outcome = await creator.resume();
    assert.equal(outcome.error, kind === 'link' ? 'SOURCE_SYMLINK_REFUSED' : 'UNOWNED_SOURCE_CACHE');
    assert.equal((await fs.lstat(entry, {bigint: true})).ino, before.ino);
    if (kind === 'directory') assert.deepEqual(await fs.readdir(entry), []);
    if (kind === 'file') assert.equal(await fs.readFile(entry, 'utf8'), 'keep this');
    if (kind === 'link') {
      assert.equal(await fs.realpath(entry), await fs.realpath(owner));
      assert.deepEqual(await fs.readdir(owner), []);
    }
    assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('.memz-cvelist-')), []);
  });
});

test('gitfile resolution refuses a forged path, missing target, link target or unmarked directory', async t => {
  const root = await fixture(t), entry = path.join(root, 'cvelist.git');
  for (const pointer of ['gitdir: ../outside', 'gitdir: /absolute', 'gitdir: ./elsewhere', 'gitdir: ./.memz-cvelist-aaaaaa\nextra']) {
    await fs.writeFile(entry, pointer + '\n');
    await assert.rejects(prepareSource(root), /UNOWNED_SOURCE_CACHE/);
  }
  const child = '.memz-cvelist-aaaaaa';
  await fs.writeFile(entry, 'gitdir: ./' + child + '\n');
  await assert.rejects(prepareSource(root), /UNOWNED_SOURCE_CACHE/);
  const owner = path.join(root, 'owner-target');
  await fs.mkdir(owner);
  await fs.symlink(owner, path.join(root, child), 'junction');
  await assert.rejects(prepareSource(root), /SOURCE_SYMLINK_REFUSED/);
  await fs.unlink(path.join(root, child));
  await fs.mkdir(path.join(root, child));
  await assert.rejects(prepareSource(root), /UNOWNED_SOURCE_CACHE/);
  assert.deepEqual(await fs.readdir(path.join(root, child)), []);
});

test('only explicitly unsupported hard links use the observable exclusive-mkdir fallback', async t => {
  const root = await fixture(t);
  const fail = code => { throw Object.assign(new Error(code), {code}); };
  const link = t.mock.method(fs, 'link', () => fail('EPERM'));
  const phases = [];
  const options = {progress: event => phases.push(event.phase), gitRunner: () => fail('TEST_GIT_BOUNDARY')};
  await assert.rejects(prepareSource(root, options), /SOURCE_CACHE_ATOMIC_PUBLISH_FAILED/);
  await assert.rejects(fs.lstat(path.join(root, 'cvelist.git')), {code: 'ENOENT'});
  assert.deepEqual(phases, []);
  link.mock.mockImplementation(() => fail('ENOTSUP'));
  await assert.rejects(prepareSource(root, options), /TEST_GIT_BOUNDARY/);
  assert.deepEqual(phases, ['initializing_cache_legacy']);
  assert.equal(await fs.readFile(path.join(root, 'cvelist.git', '.memz-cve-source.json'), 'utf8'), marker);
  const fresh = path.join(root, 'other-cache');
  await assert.rejects(prepareSource(fresh, {...options, progress: async event => {
    assert.equal(event.phase, 'initializing_cache_legacy');
    await fs.mkdir(path.join(fresh, 'cvelist.git'));
  }}), /UNOWNED_SOURCE_CACHE/);
  assert.deepEqual(await fs.readdir(path.join(fresh, 'cvelist.git')), []);
});

test('oversized blobs are rejected before reading their payload', async t => {
  const repo = await fixture(t);
  await write(repo, p1, raw('CVE-2099-10001')); const head = await commit(repo);
  const entry = (await enumerateSource(repo, head)).entries[0];
  const large = path.join(repo, 'oversized.fixture'), handle = await fs.open(large, 'w');
  try { await handle.truncate(64 * 1024 * 1024 + 1); } finally { await handle.close(); }
  const oid = await git(repo, ['hash-object', '-w', '--', large]);
  await assert.rejects(collect(repo, [{...entry, oid}]), /SOURCE_TOO_LARGE/);
});

test('owned cache resumes initialization, fetches shallow only once and supports offline continuation', async t => {
  const root = await fixture(t), repo = path.join(root, 'cvelist.git'), calls = [], phases = [];
  await fs.mkdir(repo); await fs.writeFile(path.join(repo, '.memz-cve-source.json'), marker);
  let initialized = false, remote = false, fetched = false;
  const sha = 'a'.repeat(40);
  const runner = async (location, args) => {
    assert.equal(location, repo); calls.push(args);
    if (args[0] === 'init') { initialized = true; await fs.writeFile(path.join(repo, 'config'), '[core]\n bare = true\n'); return ''; }
    if (args[0] === 'rev-parse' && args[1] === '--is-bare-repository') return initialized ? 'true\n' : 'false\n';
    if (args[0] === 'remote' && args.length === 1) return remote ? 'origin\n' : '';
    if (args[0] === 'remote' && args[1] === 'add') { remote = true; return ''; }
    if (args[0] === 'remote' && args[1] === 'get-url') return `${official}\n`;
    if (args[0] === 'rev-parse') { if (!fetched) throw new Error('SOURCE_GIT_FAILED'); return `${sha}\n`; }
    if (args[0] === 'fetch') { fetched = true; return ''; }
    if (args[0] === 'merge-base') return '';
    if (args[0] === 'update-ref') return '';
    throw new Error('Unexpected fixture command');
  };
  assert.deepEqual(await prepareSource(root, {gitRunner: runner, progress: p => phases.push(p.phase)}), {repo, commit: sha});
  assert.equal(calls.find(args => args[0] === 'fetch').includes('--depth=1'), true);
  assert.equal(calls.find(args => args[0] === 'fetch').at(-1), '+refs/heads/main:refs/memz/candidate');
  assert.deepEqual(calls.find(args => args[0] === 'update-ref'), ['update-ref','refs/memz/upstream',sha,'0'.repeat(40)]);
  calls.length = 0;
  await prepareSource(root, {gitRunner: runner});
  assert.equal(calls.find(args => args[0] === 'fetch').includes('--depth=1'), false);
  assert.deepEqual(calls.find(args => args[0] === 'update-ref'), ['update-ref','refs/memz/upstream',sha,sha]);
  calls.length = 0;
  assert.equal((await prepareSource(root, {fetch: false, gitRunner: runner})).commit, sha);
  assert.equal(calls.some(args => ['init', 'fetch'].includes(args[0])), false);
  assert.deepEqual(phases, ['fetching_source', 'source_ready']);
  await assert.rejects(prepareSource(root, {gitRunner: async (location, args) => args[0] === 'rev-parse' ? 'true' : args.length === 1 ? 'origin' : 'https://example.invalid/untrusted.git'}), /UNEXPECTED_SOURCE_REMOTE/);
});

test('unrelated fetched candidate never changes the trusted ref; validated descendants publish atomically', async t => {
  const root = await fixture(t), repo = path.join(root, 'cvelist.git');
  await fs.mkdir(repo); await git(repo, ['init','--bare']);
  await fs.writeFile(path.join(repo, '.memz-cve-source.json'), marker);
  await git(repo, ['remote','add','origin',official]);
  await write(repo, p1, raw('CVE-2099-10001')); const previous = await commit(repo);
  await git(repo, ['update-ref','refs/memz/upstream',previous]);
  const unrelated = await git(repo, ['commit-tree',`${previous}^{tree}`,'-m','independent synthetic root']);
  let candidate = unrelated;
  const runner = async (location, args) => {
    // Replaces only the network boundary: all ref, ancestry and atomic publication
    // commands below are executed by real Git against this isolated bare fixture.
    if (args[0] === 'fetch') {
      assert.equal(args.at(-1), '+refs/heads/main:refs/memz/candidate');
      await git(location, ['update-ref','refs/memz/candidate',candidate]); return '';
    }
    try { return (await exec('git', ['-C',location,...args], {windowsHide:true})).stdout; }
    catch { throw new Error('SOURCE_GIT_FAILED'); }
  };
  await assert.rejects(prepareSource(root, {gitRunner:runner}), /SOURCE_GIT_FAILED/);
  assert.equal(await git(repo, ['rev-parse','refs/memz/upstream']), previous);
  assert.equal(await git(repo, ['rev-parse','refs/memz/candidate']), unrelated);
  assert.equal((await prepareSource(root, {fetch:false})).commit, previous);
  // Repeating the failure remains safe and cannot adopt the rejected candidate.
  await assert.rejects(prepareSource(root, {gitRunner:runner}), /SOURCE_GIT_FAILED/);
  assert.equal(await git(repo, ['rev-parse','refs/memz/upstream']), previous);
  await write(repo, p2, raw('CVE-2099-20001')); candidate = await commit(repo);
  assert.equal((await prepareSource(root, {gitRunner:runner})).commit, candidate);
  assert.equal(await git(repo, ['rev-parse','refs/memz/upstream']), candidate);
});
