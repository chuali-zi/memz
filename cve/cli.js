'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {Client, Pool} = require('pg');
const {SOURCES, CVE_ID} = require('./normalize');
const {importDocument} = require('./store');
const {syncNvd, syncGit, syncKev, importPath, createDownloader, withSyncLock} = require('./sync');
const {search, evidenceContext} = require('./query');
const {serve} = require('./server');
const {capabilities} = require('./taxonomy');
const {browseTree} = require('./tree');
const {browseFacets} = require('./facet-browser');
const {syncManaged, readSyncStatus} = require('./managed-sync');
function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!/^--[a-z_]+$/.test(args[i]) || args[i + 1] === undefined || args[i + 1].startsWith('--') || args[i].slice(2) in out) throw new Error('INVALID_ARGUMENTS');
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}
async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args, opts = options(rest);
  const allowed = {capabilities: [], tree: ['stack','service','product','limit','after'],
    facets: ['by','stack','service','product','cwe','limit','after'],
    migrate: [], import: ['source','path'], sync: ['source','repo','start','end','id'], full: ['cache'], 'sync-now': ['cache'], 'patch-review': ['file','advisories'], serve: ['port','file'], query: ['id','q','vendor','product','version','cwe','cpe','kev','include_rejected','limit','after','stack','service','mode'], status: []};
  if (!allowed[command] || Object.keys(opts).some(k => !allowed[command].includes(k) && !(k === 'local' && command !== 'capabilities'))) throw new Error('INVALID_ARGUMENTS');
  if (command === 'capabilities') {process.stdout.write(`${JSON.stringify(capabilities(), null, 2)}\n`); return;}
  if (opts.local !== undefined && opts.local !== 'true') throw new Error('INVALID_ARGUMENTS');
  let inventory, advisories;
  if (command === 'patch-review') {
    if (!opts.file) throw new Error('INVENTORY_FILE_REQUIRED');
    advisories = require('./patch-review').parseAdvisories(opts.advisories);
    inventory = await require('./software-inventory').readSoftwareInventory(opts.file);
  }
  if (command === 'serve' && opts.file) inventory = await require('./software-inventory').readSoftwareInventory(opts.file);
  let connectionString = process.env.CVE_DATABASE_URL;
  if (opts.local === 'true' || (!connectionString && ['full', 'sync-now','patch-review'].includes(command))) {
    const role = command === 'migrate' ? 'owner' : ['full','sync-now','import','sync'].includes(command) ? 'ingester' : 'reader';
    connectionString = (await require('../scripts/cve_local').loadLocalConfig({role})).databaseUrl;
  }
  delete opts.local;
  if (!connectionString) throw new Error('CVE_DATABASE_URL_REQUIRED');
  if (inventory && !['127.0.0.1', '::1', 'localhost'].includes(new Client({connectionString}).connectionParameters.host)) {
    throw new Error('INVENTORY_DATABASE_MUST_BE_LOCAL');
  }
  const pool = new Pool({connectionString, max: 4, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000});
  pool.on('error', () => process.stderr.write('CVE_DATABASE_CONNECTION_LOST\n'));
  let keep = false;
  try {
    let result;
    if (command === 'migrate') {
      await pool.query(await fs.readFile(path.join(__dirname, '..', 'db', 'cve_schema.sql'), 'utf8'));
      result = {migration: 'cve_schema', status: 'complete'};
    } else if (command === 'full' || command === 'sync-now') {
      let lastProgress = 0;
      result = await syncManaged(pool, {mode: command === 'full' ? 'full' : 'incremental',
        cacheRoot: path.resolve(opts.cache || path.join(__dirname, '..', 'data', 'cve', 'sources')),
        progress: value => {
          if (value.phase !== 'importing' || !value.processed || value.processed === value.selected || Date.now() - lastProgress >= 5000) {
            process.stderr.write(`${JSON.stringify(value)}\n`); lastProgress = Date.now();
          }
        }});
    } else if (command === 'patch-review') {
      result = await require('./patch-review').reviewInventory(pool, inventory, advisories);
    } else if (command === 'import') {
      if (!SOURCES.includes(opts.source) || !opts.path) throw new Error('INVALID_ARGUMENTS');
      result = await importPath(pool, opts.source, opts.path);
    } else if (command === 'sync') {
      if (opts.source === 'nvd' && !opts.repo && !opts.id) result = await syncNvd(pool, opts);
      else if (['cvelist','ghsa'].includes(opts.source) && opts.repo && !opts.start && !opts.end && !opts.id) result = await syncGit(pool, opts.source, opts.repo);
      else if (opts.source === 'kev' && Object.keys(opts).length === 1) result = await syncKev(pool);
      else if (opts.source === 'circl' && CVE_ID.test(opts.id || '') && Object.keys(opts).length === 2) {
        result = await withSyncLock(pool, 'circl', async counts => Object.assign(counts, await importDocument(pool, 'circl', await createDownloader()(`https://vulnerability.circl.lu/api/vulnerability/${opts.id}`))));
      } else throw new Error('INVALID_ARGUMENTS');
    } else if (command === 'tree') result = await browseTree(pool, opts);
    else if (command === 'facets') result = await browseFacets(pool, opts);
    else if (command === 'query') result = evidenceContext(await search(pool, opts));
    else if (command === 'status') result = await readSyncStatus(pool);
    else if (command === 'serve') { serve(pool, Number(opts.port || 3100), inventory); keep = true; return; }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally { if (!keep) await pool.end(); }
}
if (require.main === module) main().catch(error => {
  // Never print pg/fetch/git exceptions: they can contain credentials or upstream payloads.
  const code = /^[A-Z][A-Z_0-9]{0,63}$/.test(error.message) ? error.message : 'CVE_COMMAND_FAILED';
  process.stderr.write(`${code}\n`); process.exitCode = 1;
});
module.exports = {main, options};
