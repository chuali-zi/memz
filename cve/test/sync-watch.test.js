'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {configuration} = require('../../scripts/cve_sync_watch');
const {runSyncProcess, watchSync} = require('../sync_watch');

const commit = 'a'.repeat(40);
const result = {status: 'complete', resumed: false, snapshot: {commit, total: 3, verified: true}};
const noop = () => {};
const childTest = (script, options = {}) => runSyncProcess(['-e', script],
  {signal: new AbortController().signal, report: noop, ...options});

test('watcher runs the normal local ingester regardless of the inherited database URL', () => {
  const {childArgs, intervalMs} = configuration([]);
  assert.equal(path.basename(childArgs[0]), 'cve_cli.js');
  assert.deepEqual(childArgs.slice(1), ['sync-now', '--local', 'true']);
  assert.equal(intervalMs, 900_000);
  const custom = configuration(['--interval-seconds', '60', '--cache', 'some cache']);
  assert.deepEqual(custom.childArgs.slice(-2), ['--cache', path.resolve('some cache')]);
  assert.equal(custom.intervalMs, 60_000);
  for (const args of [['--local', 'false'], ['--interval-seconds', '0'], ['--interval-seconds', '86401'],
    ['--interval-seconds', ''], ['--interval-seconds', 'NaN'], ['--cache', ' ']]) {
    assert.throws(() => configuration(args), /INVALID_WATCH_ARGUMENTS/);
  }
});

test('only accepts successful verified CLI results, and only relays selected progress fields', async () => {
  const events = [];
  const output = 'console.log(' + JSON.stringify(JSON.stringify(result)) + ');';
  const snapshot = await childTest("if(process.env.MEMZ_CVE_SYNC_GUARD_PID!==String(process.ppid))process.exit(1);" +
    "console.error(JSON.stringify({phase:'initializing_cache_legacy'}));" +
    "console.error(JSON.stringify({phase:'fetching_source',received_objects:9,received_bytes:65536,resolved_deltas:-1,remote:'private'}));" +
    "console.error(JSON.stringify({phase:'importing',processed:1,extra:'private'}));" + output,
    {report: event => events.push(event)});
  assert.deepEqual(snapshot, {commit, total: 3, resumed: false});
  assert.deepEqual(events, [{event: 'sync_progress', phase: 'initializing_cache_legacy'},
    {event: 'sync_progress', phase: 'fetching_source', received_objects: 9, received_bytes: 65536},
    {event: 'sync_progress', phase: 'importing', processed: 1}]);
  for (const body of ['null', '{}', JSON.stringify({...result, snapshot: {...result.snapshot, verified: false}})]) {
    await assert.rejects(childTest('console.log(' + JSON.stringify(body) + ')'), /CVE_SYNC_INVALID_RESULT/);
  }
  await assert.rejects(childTest(output + "console.error('SOURCE_GIT_FAILED');process.exitCode=1;"), /SOURCE_GIT_FAILED/);
  await assert.rejects(childTest("console.error('unexpected private details');process.exitCode=1;"), /^Error: CVE_SYNC_FAILED$/);
});

test('bounded backoff recovers after consecutive failures and immediately follows a resumed commit', async () => {
  const controller = new AbortController(), events = [], delays = [];
  let attempts = 0, active = 0, maxActive = 0;
  const sync = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await Promise.resolve();
      attempts++;
      if (attempts <= 7 || attempts === 10) throw new Error('connection failed privately');
      return {commit, total: 3, resumed: attempts === 8};
    } finally { active--; }
  };
  await watchSync({sync, intervalMs: 12_000, signal: controller.signal, report: event => events.push(event),
    wait: async ms => { delays.push(ms); if (attempts === 10) controller.abort(); }});
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 12_000, 30_000]);
  assert.equal(maxActive, 1);
  assert.deepEqual(events.filter(e => e.event === 'sync_verified').map(e => e.next_attempt_ms), [0, 12_000]);
  const retries = events.filter(e => e.event === 'sync_retry');
  assert.equal(retries.at(-1).consecutive_failures, 1);
  assert.ok(retries.every(e => e.error_code === 'CVE_SYNC_FAILED'));
  assert.equal(events.at(-1).event, 'watch_stopped');
});

test('shutdown interrupts a pending timer without starting another attempt', async () => {
  const controller = new AbortController(), events = [];
  await watchSync({signal: controller.signal, sync: async () => ({commit, total: 3, resumed: false}),
    report(event) {
      events.push(event);
      if (event.event === 'sync_verified') setImmediate(() => controller.abort());
    }});
  assert.deepEqual(events.map(e => e.event), ['sync_started', 'sync_verified', 'watch_stopped']);
});

test('a stalled worker and its subprocess are stopped before retry', async () => {
  // Finite natural lifetimes also bound cleanup if the test harness restricts signals.
  const code = "const {spawn}=require('node:child_process');" +
    "const sub=spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'ignore',windowsHide:true});" +
    "console.error(JSON.stringify({phase:'importing',processed:sub.pid}));setTimeout(()=>{},8000);";
  const events = [];
  const start = Date.now();
  await assert.rejects(childTest(code, {idleMs: 1000, report: e => events.push(e)}), /CVE_SYNC_STALLED/);
  const pid = events.find(e => e.event === 'sync_progress')?.processed;
  assert.ok(pid > 0);
  assert.ok(events.some(e => e.event === 'worker_stopping' && e.reason === 'CVE_SYNC_STALLED'));
  assert.equal(events.some(e => e.event === 'termination_failed'), false);
  assert.ok(Date.now() - start < 7500, 'stalled process should stop before its natural exit');
  // Killing a POSIX process group can leave a reaped-later zombie in CI containers.
  // On Windows a direct liveness query confirms the entire task tree has stopped.
  if (process.platform === 'win32') assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
});

test('import progress keeps a healthy worker alive beyond its idle timeout', async () => {
  const code = "let n=0;const timer=setInterval(()=>{console.error(JSON.stringify({phase:'importing',processed:++n}));" +
    "if(n===5){clearInterval(timer);console.log(" + JSON.stringify(JSON.stringify(result)) + ");}},400);";
  const snapshot = await childTest(code, {idleMs: 1500});
  assert.deepEqual(snapshot, {commit, total: 3, resumed: false});
});

test('shutdown during a running worker terminates it without retry', async () => {
  const controller = new AbortController(), events = [];
  const report = e => {
    events.push(e.event);
    if (e.event === 'sync_progress') controller.abort();
  };
  await watchSync({signal: controller.signal, report, sync: () => childTest(
    "console.error(JSON.stringify({phase:'fetching_source'}));setTimeout(()=>{},8000);",
    {signal: controller.signal, report})});
  assert.deepEqual(events, ['sync_started', 'sync_progress', 'worker_stopping', 'watch_stopped']);
});

test('hard-killing just the watcher releases both a stuck CLI and its Git-like subprocess', async t => {
  // These two otherwise idle processes remain alive long after the assertion deadline.
  const worker = `
    const {spawn} = require('node:child_process');
    const git = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
      {stdio: 'ignore', windowsHide: true});
    console.error(JSON.stringify({phase: 'importing', processed: process.pid, selected: git.pid}));
    setTimeout(() => {}, 20000);
  `;
  const watcher = `
    const {runSyncProcess} = require(${JSON.stringify(require.resolve('../sync_watch'))});
    runSyncProcess(['-e', ${JSON.stringify(worker)}], {
      signal: new AbortController().signal,
      report(event) { if (event.event === 'sync_progress') process.send(event); }
    }).catch(() => { process.exitCode = 1; });
  `;
  const parent = spawn(process.execPath, ['-e', watcher],
    {stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true});
  t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL'); });
  const [ready] = await once(parent, 'message', {signal: AbortSignal.timeout(8000)});
  const pids = [ready.processed, ready.selected];
  function running(pid) {
    try {
      process.kill(pid, 0);
      if (process.platform === 'linux') {
        // An exited orphan can remain in /proc until the container's init reaps it.
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        return stat[stat.lastIndexOf(')') + 2] !== 'Z';
      }
      return true;
    } catch (error) {
      if (error.code === 'ESRCH' || error.code === 'ENOENT') return false;
      throw error;
    }
  }
  assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 0 && running(pid)));
  const exited = once(parent, 'exit');
  assert.ok(parent.kill('SIGKILL'));
  await exited;
  const deadline = Date.now() + 7000;
  while (pids.some(running) && Date.now() < deadline) await sleep(50);
  assert.deepEqual(pids.map(running), [false, false]);
});
