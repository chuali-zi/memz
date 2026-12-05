'use strict';

const path = require('node:path');
const {parseArgs} = require('node:util');
const {watchSync, runSyncProcess, POLL_MS} = require('../cve/sync_watch');

function configuration(args) {
  let values;
  try {
    ({values} = parseArgs({args, options: {
      cache: {type: 'string'}, 'interval-seconds': {type: 'string'}, help: {type: 'boolean'}
    }}));
  } catch { throw new Error('INVALID_WATCH_ARGUMENTS'); }
  if (values.help) return {help: true};
  const seconds = values['interval-seconds'] ?? String(POLL_MS / 1000);
  if (!/^[1-9]\d*$/.test(seconds) || Number(seconds) > 86_400 ||
      (values.cache !== undefined && (!values.cache.trim() || values.cache.startsWith('--')))) {
    throw new Error('INVALID_WATCH_ARGUMENTS');
  }
  const childArgs = [path.join(__dirname, 'cve_cli.js'), 'sync-now', '--local', 'true'];
  if (values.cache) childArgs.push('--cache', path.resolve(values.cache));
  return {childArgs, intervalMs: Number(seconds) * 1000};
}

async function main() {
  const options = configuration(process.argv.slice(2));
  if (options.help) {
    process.stdout.write('node scripts/cve_sync_watch.js [--interval-seconds 900] [--cache PATH]\n');
    return;
  }
  const controller = new AbortController();
  const onStop = () => controller.abort();
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
  const signal = controller.signal;
  const report = event => process.stdout.write(JSON.stringify({at: new Date().toISOString(), ...event}) + '\n');
  try {
    await watchSync({sync: () => runSyncProcess(options.childArgs, {report, signal}),
      signal, report, intervalMs: options.intervalMs});
  } finally {
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
  }
}

if (require.main === module) main().catch(error => {
  process.stderr.write((error.message === 'INVALID_WATCH_ARGUMENTS' ? error.message : 'CVE_WATCH_FAILED') + '\n');
  process.exitCode = 1;
});
module.exports = {configuration};
