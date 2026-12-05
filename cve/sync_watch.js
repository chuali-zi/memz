'use strict';

const {execFile, fork, spawn} = require('node:child_process');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {setTimeout: sleep} = require('node:timers/promises');
const {promisify} = require('node:util');
const execute = promisify(execFile);

const POLL_MS = 15 * 60_000;
const MAX_RETRY_MS = 15 * 60_000;
const FIRST_RETRY_MS = 30_000;
// A first import can run for hours. Only time without a progress message counts.
// The fetch worker reports changes measured by its local Git process.
const IDLE_MS = 30 * 60_000;
const progressPhases = new Set(['initializing_cache_legacy', 'fetching_source', 'source_ready', 'enumerating', 'importing', 'verifying', 'complete']);
const errorCode = value => /^[A-Z][A-Z_0-9]{0,63}$/.test(value) ? value : 'CVE_SYNC_FAILED';

async function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await execute(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, timeout: 15_000});
  } else {
    // The worker owns a separate process group, including its Git subprocesses.
    process.kill(-child.pid, 'SIGKILL');
  }
}

async function runWorker(args, {signal, report, idleMs}) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    // The guardian owns this CLI process tree. Git must stay in the same group.
    env: {...process.env, MEMZ_CVE_SYNC_GUARD_PID: String(process.pid)}
  });
  let output = '', outputBytes = 0, lastError = 'CVE_SYNC_FAILED';
  let idleTimer, killRetryTimer, killing, stopReason, closed = false;
  const completion = new Promise(resolve => child.once('close', code => {
    closed = true;
    resolve(code);
  }));
  child.on('error', () => { lastError = 'CVE_WORKER_FAILED'; });
  async function terminate() {
    try {
      await killTree(child);
    } catch {
      if (closed || child.exitCode !== null || child.signalCode !== null) return;
      // Never start a replacement while a worker may still be writing.
      report({event: 'termination_failed', retry_ms: FIRST_RETRY_MS});
      killRetryTimer = setTimeout(() => { killing = terminate(); }, FIRST_RETRY_MS);
    }
  }
  function stop(reason) {
    if (stopReason || closed) return;
    stopReason = reason;
    clearTimeout(idleTimer);
    report({event: 'worker_stopping', reason});
    killing = terminate();
  }
  function resetIdleTimer() {
    clearTimeout(idleTimer);
    if (!stopReason) idleTimer = setTimeout(() => stop('CVE_SYNC_STALLED'), idleMs);
  }
  function onAbort() { stop('CVE_WATCH_STOPPED'); }
  signal.addEventListener('abort', onAbort, {once: true});
  resetIdleTimer();
  const lines = createInterface({input: child.stderr, crlfDelay: Infinity});
  lines.on('line', line => {
    if (/^[A-Z][A-Z_0-9]{0,63}$/.test(line)) { lastError = line; return; }
    let update;
    try { update = JSON.parse(line); } catch { return; }
    if (!progressPhases.has(update?.phase)) return;
    resetIdleTimer();
    const progress = {event: 'sync_progress', phase: update.phase};
    const fields = update.phase === 'fetching_source'
      ? ['received_objects', 'received_bytes', 'resolved_deltas'] : ['processed', 'selected', 'total'];
    for (const key of fields) {
      if (Number.isSafeInteger(update[key]) && update[key] >= 0) progress[key] = update[key];
    }
    report(progress);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    outputBytes += Buffer.byteLength(chunk);
    if (outputBytes <= 64 * 1024) output += chunk;
    else stop('CVE_SYNC_INVALID_RESULT');
  });
  let code;
  try { code = await completion; }
  finally {
    clearTimeout(idleTimer);
    clearTimeout(killRetryTimer);
    signal.removeEventListener('abort', onAbort);
    lines.close();
    // The leader can close before Windows finishes walking its process tree.
    if (killing) await killing;
  }
  if (stopReason) throw new Error(stopReason);
  if (code !== 0) throw new Error(lastError);
  let result;
  try { result = JSON.parse(output); } catch { throw new Error('CVE_SYNC_INVALID_RESULT'); }
  const snapshot = result?.snapshot;
  if (result?.status !== 'complete' || typeof result.resumed !== 'boolean' ||
      snapshot?.verified !== true || !/^[a-f0-9]{40}$/.test(snapshot.commit) ||
      !Number.isSafeInteger(snapshot.total) || snapshot.total < 1) throw new Error('CVE_SYNC_INVALID_RESULT');
  return {commit: snapshot.commit, total: snapshot.total, resumed: result.resumed};
}

// The guardian owns the CLI and its pipes. Losing the watcher's IPC channel
// cancels the CLI even if it is stuck waiting on Git, PostgreSQL or a socket.
async function guardWorker() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('disconnect', stop);
  process.on('message', message => { if (message === 'stop') stop(); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  if (!process.connected) return;
  const report = event => {
    if (process.connected) process.send({event}, error => { if (error) stop(); });
  };
  let reply;
  try {
    const [idleMs, ...args] = process.argv.slice(2);
    const snapshot = await runWorker(args, {signal: controller.signal, report, idleMs: Number(idleMs)});
    reply = {snapshot};
  } catch (error) {
    reply = {error_code: errorCode(error.message)};
    process.exitCode = 1;
  }
  if (process.connected) await new Promise(resolve => process.send(reply, resolve));
  if (process.connected) process.disconnect();
}

async function runSyncProcess(args, {signal, report, idleMs = IDLE_MS}) {
  signal.throwIfAborted();
  const guardian = fork(__filename, [String(idleMs), ...args], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    detached: process.platform !== 'win32', windowsHide: true
  });
  let snapshot, failure = 'CVE_WORKER_FAILED';
  guardian.on('error', () => { failure = 'CVE_WORKER_FAILED'; });
  guardian.on('message', message => {
    if (message.event) report(message.event);
    if (message.snapshot) snapshot = message.snapshot;
    if (message.error_code) failure = message.error_code;
  });
  const stop = () => { if (guardian.connected) guardian.send('stop', () => {}); };
  signal.addEventListener('abort', stop, {once: true});
  try {
    const code = await new Promise(resolve => guardian.once('close', resolve));
    if (code !== 0 || !snapshot) throw new Error(failure);
    return snapshot;
  } finally { signal.removeEventListener('abort', stop); }
}

async function watchSync({sync, signal, report, intervalMs = POLL_MS,
  wait = ms => sleep(ms, undefined, {signal})}) {
  let failures = 0, retryMs = FIRST_RETRY_MS;
  while (!signal.aborted) {
    report({event: 'sync_started'});
    let delay;
    try {
      const snapshot = await sync();
      failures = 0;
      retryMs = FIRST_RETRY_MS;
      // A resumed run finishes its pinned commit offline. Fetch HEAD immediately.
      delay = snapshot.resumed ? 0 : intervalMs;
      report({event: 'sync_verified', ...snapshot, next_attempt_ms: delay});
    } catch (error) {
      if (signal.aborted) break;
      failures += 1;
      delay = retryMs;
      retryMs = Math.min(MAX_RETRY_MS, retryMs * 2);
      report({event: 'sync_retry', error_code: errorCode(error.message),
        consecutive_failures: failures, next_attempt_ms: delay});
    }
    if (delay && !signal.aborted) {
      try { await wait(delay); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
  report({event: 'watch_stopped'});
}

module.exports = {POLL_MS, watchSync, runSyncProcess, killTree};
if (require.main === module && process.send) guardWorker().catch(() => { process.exitCode = 1; });
