'use strict';
const express = require('express');
const http = require('node:http');
const {search, evidenceContext} = require('./query');
const {CVE_ID} = require('./normalize');
const {transaction} = require('./store');
const {capabilities} = require('./taxonomy');
const {browseTree} = require('./tree');
const {browseFacets} = require('./facet-browser');
const {readSyncStatus} = require('./managed-sync');
const MAX_HTTP_DATABASE_READS = 4;
const readsBusy = new Error('CVE_READ_CAPACITY_EXCEEDED');

function bulletinResponse(parsed, results) {
  // Interleave independent inputs. Keep evidence for each input attached to its
  // own finding when two components point to the same bulletin.
  const hits = new Map();
  const inputs = results.map(({items, ...info}) => info);
  for (let pos = 0; results.some(group => group.items?.[pos]); pos++) {
    for (const [input_index, group] of results.entries()) {
      const hit = group.items?.[pos];
      if (!hit) continue;
      const evidence = {input_index, match_reason:hit.match_reason};
      if (group.kind === 'description') Object.assign(evidence, {excerpt:hit.excerpt, pointer:hit.excerpt_pointer});
      else Object.assign(evidence, {publisher_status:hit.status, reason:hit.reason,
        pointer:hit.statements?.[0]?.pointer, statements:hit.statements.map(s=>({pointer:s.pointer, version_relation:s.version_relation})),
        patch_references:hit.references, condition_pointers:hit.condition_pointers});
      const item = hits.get(hit.cve_id);
      if (item) item.matches.push({...evidence, observation_id:hit.observation_id});
      else hits.set(hit.cve_id, {cve_id:hit.cve_id, title:hit.title, observation_id:hit.observation_id,
        observation_path:hit.observation_path, source_url:hit.source_url, source_modified:hit.source_modified, matches:[evidence]});
    }
  }
  return {schema:'memz.cve.bulletin-search.v1', items:[...hits.values()].slice(0,5), inputs,
    partial_input:parsed.partial, truncated:hits.size > 5 || results.some(r => r.candidates_truncated || r.results_truncated)};
}

// All HTTP reads acquire and release a client through transaction(). Charge
// the slot through COMMIT/ROLLBACK, even if the requesting socket goes away.
function admittedReadPool(pool) {
  const limit = Math.min(MAX_HTTP_DATABASE_READS, pool.options?.max ?? MAX_HTTP_DATABASE_READS);
  let active = 0;
  return {
    async connect() {
      if (active >= limit) throw readsBusy;
      active++;
      try {
        const client = await pool.connect();
        return {
          query: client.query.bind(client),
          release() {
            try { client.release(); } finally { active--; }
          }
        };
      } catch (error) {
        active--;
        throw error;
      }
    }
  };
}

function createApp(databasePool, inventory = {components: []}) {
  const pool = admittedReadPool(databasePool);
  const app = express(); app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || '')) return res.status(403).json({error: 'LOOPBACK_ONLY'});
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return res.status(403).json({error: 'INVALID_ORIGIN'});
    const bulletinSearch = req.method === 'POST' && req.path === '/api/cve/search';
    if (!bulletinSearch && !['GET', 'HEAD'].includes(req.method)) return res.status(405).set('Allow', 'GET, HEAD').json({error: 'READ_ONLY'});
    next();
  });
  function send(res, value, budget = 262144) {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > budget) return res.status(413).json({error: 'OUTPUT_BUDGET_EXCEEDED', hint: 'Reduce limit or request one observation.'});
    return res.type('json').send(body);
  }
  app.get('/health/ready', async (req, res) => {
    await transaction(pool, c => c.query('SELECT f.catalog_scope FROM cve.records r LEFT JOIN cve.facets f USING(source,source_id,cve_id) LIMIT 1'), {readOnly: true});
    res.json({ready: true});
  });
  app.get('/api/cve/capabilities', (req, res) => Object.keys(req.query).length
    ? res.status(400).json({error: 'INVALID_QUERY'}) : send(res, capabilities(), 65536));
  app.get('/api/cve/tree', async (req, res) => send(res, await browseTree(pool, req.query), 65536));
  app.get('/api/cve/facets', async (req, res) => send(res, await browseFacets(pool, req.query)));
  app.get('/api/cve/sync-status', async (req, res) => Object.keys(req.query).length
    ? res.status(400).json({error: 'INVALID_QUERY'}) : send(res, await readSyncStatus(pool), 65536));
  app.get('/api/cve/search', async (req, res) => send(res, evidenceContext(await search(pool, req.query))));
  app.post('/api/cve/search',
    express.text({type:['application/json', 'text/plain'], limit:'16kb', inflate:false}),
    async (req, res) => {
      if (!req.is(['application/json','text/plain'])) return res.status(415).json({error:'EXPECTED_TEXT_OR_JSON'});
      if (Object.keys(req.query).length || typeof req.body !== 'string' || !req.body.trim()) {
        return res.status(400).json({error:'INVALID_QUERY'});
      }
      let body = req.body;
      if (req.is('application/json')) {
        try { body = JSON.parse(body); } catch {
          if (!/^\s*[{\[]/.test(body)) return res.status(400).json({error:'INVALID_QUERY'});
        }
      }
      const {interpretBulletinInput} = require('./bulletin-input');
      const {findBulletins, reviewRegisteredComponent} = require('./bulletin-lookup');
      const parsed = interpretBulletinInput(body, inventory);
      const results = [];
      for (const item of parsed.requests) {
        if (item.kind === 'clarify') { results.push(item); continue; }
        if (item.kind === 'description') {
          results.push({kind:item.kind, pointer:item.pointer, ...await findBulletins(pool, item.text)});
        } else {
          const {component, ...match} = item;
          results.push({...match, inventory_pointer:component.input_pointer, installed_version:component.version,
            ...await reviewRegisteredComponent(pool, component)});
        }
      }
      return send(res, bulletinResponse(parsed, results));
    });
  app.get('/api/cve/context', async (req, res) => send(res, evidenceContext(await search(pool, req.query)), 65536));
  app.get('/api/cve/observations/:id', async (req, res) => {
    if (!/^[1-9]\d{0,17}$/.test(req.params.id) || Object.keys(req.query).length) return res.status(400).json({error: 'INVALID_QUERY'});
    const row = await transaction(pool, async c => (await c.query('SELECT * FROM cve.observations WHERE id=$1', [req.params.id])).rows[0], {readOnly: true});
    return row ? send(res, {untrusted_data: true, observation: row}, 16 * 1024 * 1024) : res.status(404).json({error: 'NOT_FOUND'});
  });
  app.get('/api/cve/:id', async (req, res) => {
    const id = req.params.id.toUpperCase();
    if (!CVE_ID.test(id) || Object.keys(req.query).length) return res.status(400).json({error: 'INVALID_QUERY'});
    const result = await search(pool, {id, include_rejected: 'true', limit: '1'});
    return result.items.length ? send(res, evidenceContext(result)) : res.status(404).json({error: 'NOT_FOUND'});
  });
  app.use((req, res) => res.status(404).json({error: 'NOT_FOUND'}));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error === readsBusy) return res.status(503).set('Retry-After', '1').json({error: readsBusy.message});
    if (error.status === 413 || error.status === 415) return res.status(error.status).json({error:error.status === 413 ? 'INPUT_TOO_LARGE' : 'UNSUPPORTED_ENCODING'});
    const status = error.status === 400 ? 400 : error.status === 501 ? 501 : 503;
    res.status(status).json({error: status === 400 ? 'INVALID_QUERY' : status === 501 ? 'RETRIEVAL_MODE_NOT_IMPLEMENTED' : 'CVE_DATABASE_UNAVAILABLE'});
  });
  return app;
}
function serve(pool, port = 3100, inventory) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
  const server = http.createServer({requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 8192}, createApp(pool, inventory));
  server.listen(port, '127.0.0.1', () => process.stderr.write(`CVE read API: http://127.0.0.1:${port}\n`));
  const stop = () => { server.close(() => pool.end()); server.closeIdleConnections(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  server.on('error', () => { process.stderr.write('CVE_LISTEN_FAILED\n'); pool.end(); process.exitCode = 1; });
  return server;
}
module.exports = {createApp, serve};
