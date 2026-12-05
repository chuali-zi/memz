'use strict';
const assert = require('node:assert/strict');
const {once} = require('node:events');
const test = require('node:test');
const {createApp} = require('../server');

async function listen(t, pool) {
  const server = createApp(pool).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = 'http://127.0.0.1:' + server.address().port;
  return {server, get: (path, options) => fetch(base + path, options)};
}

async function assertOverloaded(response) {
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '1');
  assert.deepEqual(await response.json(), {error: 'CVE_READ_CAPACITY_EXCEEDED'});
}

test('all database routes share four slots while discovery and parameter validation remain available', {timeout: 10000}, async t => {
  const full = Promise.withResolvers();
  const connected = Promise.withResolvers();
  let attempts = 0;
  const {get} = await listen(t, {
    async connect() {
      if (++attempts === 4) full.resolve();
      await connected.promise;
      return {query: async () => ({rows: []}), release() {}};
    }
  });
  const pending = Promise.all(Array.from({length: 4}, () => get('/health/ready')));
  try {
    await full.promise;
    for (const path of ['/health/ready', '/api/cve/sync-status', '/api/cve/tree', '/api/cve/facets',
      '/api/cve/search?product=example', '/api/cve/context?product=example',
      '/api/cve/observations/1', '/api/cve/CVE-2025-1234']) {
      await assertOverloaded(await get(path));
    }
    assert.equal((await get('/api/cve/capabilities')).status, 200);
    assert.equal((await get('/api/cve/observations/invalid')).status, 400);
    assert.equal((await get('/api/cve/context?mode=natural_language&q=x')).status, 501);
    assert.equal(attempts, 4);
  } finally {
    connected.resolve();
    for (const response of await pending) assert.equal(response.status, 200);
  }
  assert.equal((await get('/health/ready')).status, 200);
  assert.equal(attempts, 5);
});

test('a disconnected client holds its slot until the failing query and rollback finish', {timeout: 10000}, async t => {
  const started = Promise.withResolvers();
  const query = Promise.withResolvers();
  const rollingBack = Promise.withResolvers();
  const rollback = Promise.withResolvers();
  const released = Promise.withResolvers();
  let attempts = 0;
  const {server, get} = await listen(t, {
    options: {max: 1},
    async connect() {
      const first = ++attempts === 1;
      return {
        async query(sql) {
          if (first && sql.startsWith('SELECT')) {
            started.resolve();
            await query.promise;
            throw new Error('read failed');
          }
          if (sql === 'ROLLBACK') {
            rollingBack.resolve();
            await rollback.promise;
          }
          return {rows: []};
        },
        release: () => released.resolve()
      };
    }
  });
  const disconnected = Promise.withResolvers();
  server.once('request', req => req.socket.once('close', disconnected.resolve));
  const controller = new AbortController();
  const original = get('/health/ready', {signal: controller.signal});
  try {
    await started.promise;
    controller.abort();
    await assert.rejects(original, {name: 'AbortError'});
    await disconnected.promise;
    await assertOverloaded(await get('/health/ready'));
    query.resolve();
    await rollingBack.promise;
    await assertOverloaded(await get('/health/ready'));
    assert.equal(attempts, 1);
  } finally {
    query.resolve();
    rollback.resolve();
  }
  await released.promise;
  assert.equal((await get('/health/ready')).status, 200);
});

test('a failed acquisition frees its slot and preserves the database error response', {timeout: 10000}, async t => {
  let attempts = 0;
  const {get} = await listen(t, {
    options: {max: 1},
    async connect() {
      if (++attempts === 1) throw new Error('database unavailable');
      return {query: async () => ({rows: []}), release() {}};
    }
  });
  const failure = await get('/health/ready');
  assert.equal(failure.status, 503);
  assert.equal(failure.headers.has('Retry-After'), false);
  assert.deepEqual(await failure.json(), {error: 'CVE_DATABASE_UNAVAILABLE'});
  assert.equal((await get('/health/ready')).status, 200);
});
