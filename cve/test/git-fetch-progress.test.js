'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFile, spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {promisify} = require('node:util');
const exec = promisify(execFile);
const {runGitFetch} = require('../git-source');

// Substitute only the Git executable. Pipes, progress decoding, idle timers
// and OS process ownership remain the ones used by manual sync-now.
function fetchFixture(program, options = {}) {
  return runGitFetch('.', ['fetch', '--progress'], {
    reportIntervalMs: 0, ...options,
    launch(command, args, spawnOptions) {
      assert.equal(command, 'git');
      assert.ok(args.includes('fetch.unpackLimit=1'));
      assert.ok(args.includes('maintenance.autoDetach=false'));
      assert.ok(args.includes('gc.autoDetach=false'));
      assert.equal(spawnOptions.env.LC_ALL, 'C');
      return spawn(process.execPath, ['-e', program], spawnOptions);
    }
  });
}

test('continued bytes in a single object extend the fetch beyond the initial idle budget', async () => {
  const updates = [];
  const started = performance.now();
  await fetchFixture(`
    let n = 0;
    const timer = setInterval(() => {
      process.stderr.write('Receiving obj');
      process.stderr.write('ects:  50% (1/2), ' + ++n + '.50 KiB | 1.00 KiB/s\\r');
      if (n === 6) {
        clearInterval(timer);
        process.stderr.write('Receiving objects: 100% (2/2), 7.50 KiB | 1.00 KiB/s, done.\\n');
        process.stderr.write('Resolving deltas: 100% (1/1), completed with 1 local object.\\n');
      }
    }, 350);
  `, {idleMs: 1500, progress: update => updates.push(update)});
  assert.ok(performance.now() - started > 1500);
  assert.deepEqual(updates.map(u => u.received_bytes), [1536, 2560, 3584, 4608, 5632, 6656, 7680, 7680]);
  assert.deepEqual(updates.at(-1), {phase: 'fetching_source', received_objects: 2, received_bytes: 7680, resolved_deltas: 1});
});

test('duplicate counters, remote text and changing rates cannot keep a silent fetch alive', async () => {
  const updates = [];
  const started = performance.now();
  await assert.rejects(fetchFixture(`
    let n = 1;
    const emit = () => {
      process.stderr.write('Receiving objects:  1% (1/100), 1 KiB | ' + n + ' bytes/s\\r');
      process.stderr.write('remote: Receiving objects: 50% (' + n + '/100), ' + n + ' MiB | 1 MiB/s\\n');
      process.stderr.write('Receiving objects: 50% (' + n + '/100), private diagnostic\\n');
      n++;
    };
    emit();
    const timer = setInterval(emit, 70);
    setTimeout(() => clearInterval(timer), 8000);
  `, {idleMs: 1000, progress: update => updates.push(update)}), /^Error: SOURCE_FETCH_STALLED$/);
  assert.ok(performance.now() - started < 7500, 'fixture should terminate before its natural exit');
  assert.deepEqual(updates, [{phase: 'fetching_source', received_objects: 1, received_bytes: 1024}]);
});

test('standalone timeout cleans up Git and its helper before returning', async () => {
  let helper;
  await assert.rejects(fetchFixture(`
    const {spawn} = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], {stdio: 'ignore', windowsHide: true});
    process.stderr.write('Receiving objects:  1% (' + child.pid + '/' + child.pid * 100 + ')\\r');
    setTimeout(() => {}, 12000);
  `, {idleMs: 1000, progress: event => { helper = event.received_objects; }}), /SOURCE_FETCH_STALLED/);
  assert.ok(helper > 0);
  if (process.platform === 'win32') assert.throws(() => process.kill(helper, 0), {code: 'ESRCH'});
});

test('Git errors and partial or oversized stderr records expose only a stable code', async () => {
  const updates = [];
  await assert.rejects(fetchFixture(`
    process.stdout.write('private response');
    process.stderr.write('private remote URL'.repeat(1000));
    process.stderr.write('Receiving objects: 100% (9/9)\\r');
    process.stderr.write('remote: Receiving objects: 100% (8/8)\\n');
    process.stderr.write('Receiving objects: 100% (7/6)\\r');
    process.stderr.write('Receiving obj');
    process.exitCode = 1;
  `, {progress: event => updates.push(event)}), /^Error: SOURCE_GIT_FAILED$/);
  assert.deepEqual(updates, []);
});

const firstFetch = ['fetch', '--progress', '--no-tags', '--depth=1', 'origin', '+refs/heads/main:refs/memz/candidate'];
async function git(repo, args) {
  return (await exec('git', ['-c', 'maintenance.auto=false', '-C', repo, ...args], {windowsHide: true})).stdout.trim();
}
async function nextCommit(upstream, text) {
  await fs.writeFile(path.join(upstream, 'public-fixture.txt'), text);
  await git(upstream, ['add', 'public-fixture.txt']);
  await git(upstream, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', text]);
  return git(upstream, ['rev-parse', 'HEAD']);
}
async function localSource(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memz-fetch-progress-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const upstream = path.join(root, 'upstream'), repo = path.join(root, 'cache.git');
  await fs.mkdir(upstream); await fs.mkdir(repo);
  await git(upstream, ['init', '-b', 'main']);
  await git(repo, ['init', '--bare']);
  await git(repo, ['remote', 'add', 'origin', pathToFileURL(upstream).href]);
  const head = await nextCommit(upstream, 'first');
  return {upstream, repo, head};
}

test('an interrupted local shallow publication recovers after the upstream head advances', async t => {
  const {upstream, repo, head} = await localSource(t);
  const script = `
    const [modulePath, repo, args] = process.argv.slice(1);
    const fs = require('node:fs/promises'), path = require('node:path');
    const link = fs.link;
    fs.link = async (src, dst) => {
      await link(src, dst);
      if (dst === path.join(repo, 'shallow')) {
        process.send('shallow published');
        await new Promise(() => setInterval(() => {}, 10000));
      }
    };
    require(modulePath).runGitFetch(repo, JSON.parse(args)).catch(() => process.exit(1));
  `;
  const worker = spawn(process.execPath, ['-e', script, require.resolve('../git-source'), repo, JSON.stringify(firstFetch)],
    {windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
  const exited = once(worker, 'exit');
  t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); });
  const [notice] = await once(worker, 'message', {signal: AbortSignal.timeout(10000)});
  assert.equal(notice, 'shallow published');
  worker.kill('SIGKILL');
  await exited;
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/bootstrap']), head);
  await assert.rejects(git(repo, ['rev-parse', '--verify', 'refs/memz/candidate']));
  await assert.rejects(fs.lstat(path.join(repo, 'shallow.lock')), {code: 'ENOENT'});
  const next = await nextCommit(upstream, 'second');
  await runGitFetch(repo, firstFetch);
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/candidate']), next);
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/bootstrap']), head);
  assert.equal(await fs.readFile(path.join(repo, 'shallow'), 'utf8'), head + '\n');
  await git(repo, ['merge-base', '--is-ancestor', head, next]);
});

test('legacy candidate can establish the shallow boundary, conflicting bootstrap receipts cannot', async t => {
  const {upstream, repo, head} = await localSource(t);
  // Exact fetch made by the old code, with neither upstream nor bootstrap ref yet.
  await git(repo, firstFetch);
  const next = await nextCommit(upstream, 'second');
  await runGitFetch(repo, firstFetch);
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/candidate']), next);
  await git(repo, ['update-ref', 'refs/memz/bootstrap', next]);
  await git(repo, ['update-ref', 'refs/memz/candidate', head]);
  await assert.rejects(runGitFetch(repo, firstFetch), /SOURCE_BOOTSTRAP_REQUIRES_REVIEW/);
  assert.equal(await fs.readFile(path.join(repo, 'shallow'), 'utf8'), head + '\n');
});

test('same-size pack collision is preserved and reported', async t => {
  const {repo} = await localSource(t);
  const link = fs.link;
  let existing, bytes;
  t.mock.method(fs, 'link', async (src, dst) => {
    if (!existing && dst.endsWith('.pack')) {
      existing = dst;
      bytes = Buffer.from(await fs.readFile(src)); bytes[0] ^= 1;
      await fs.writeFile(dst, bytes, {flag: 'wx'});
    }
    return link(src, dst);
  });
  await assert.rejects(runGitFetch(repo, firstFetch), /SOURCE_BOOTSTRAP_PACK_CONFLICT/);
  assert.deepEqual(await fs.readFile(existing), bytes);
  await assert.rejects(fs.lstat(path.join(repo, 'shallow')), {code: 'ENOENT'});
  assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.memz-fetch-')), []);
});

test('no-hardlink volume publishes the verified bootstrap through a local Git fetch', async t => {
  const {repo, head} = await localSource(t);
  t.mock.method(fs, 'link', () => { throw Object.assign(new Error(), {code: 'ENOTSUP'}); });
  await runGitFetch(repo, firstFetch);
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/candidate']), head);
  assert.equal(await git(repo, ['rev-parse', 'refs/memz/bootstrap']), head);
  assert.equal(await fs.readFile(path.join(repo, 'shallow'), 'utf8'), head + '\n');
});
