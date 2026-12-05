'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {browseFacets, parseFacetQuery} = require('../facet-browser');

// The database suite verifies grouping on real records. These tests exercise
// the public wire contract, including the cursors returned to callers.
function pageFixture(rows = []) {
  return {async connect() {
    return {release() {}, async query(statement) {
      if (typeof statement === 'object') return {rows};
      if (statement.startsWith('SELECT count(DISTINCT')) return {rows: [{total: 7}]};
      return {rows: []};
    }};
  }};
}

test('classification accepts each dimension independently and rejects unsupported inputs', () => {
  assert.deepEqual(parseFacetQuery({cwe: 'CWE-79'}), {cwe: 'CWE-79', limit: 10});
  for (const name of ['SQL 注入', 'SQL注入', 'SQL Injection', 'SQLi', 'cwe-89']) {
    assert.equal(parseFacetQuery({cwe: name}).cwe, 'CWE-89');
  }
  for (const name of ['XSS', '跨站脚本']) assert.equal(parseFacetQuery({cwe: name}).cwe, 'CWE-79');
  assert.equal(parseFacetQuery({cwe: '路径遍历'}).cwe, 'CWE-22');
  assert.equal(parseFacetQuery({by: 'service', product: ' NGINX ', limit: '50'}).product, 'NGINX');
  for (const input of [
    null, [], {by: 'cve_id;'}, {cwe: 'CWE-abc'}, {cwe: 'possibly XSS'}, {stack: 'toString'}, {service: 'nginx'},
    {version: '1.0'}, {product: ['one', 'two']}, {product: '\u0000'}, {product: '\ud800'},
    {product: 'x'.repeat(301)}, {limit: '0'}, {limit: 51}, {limit: 1.5}, {limit: []},
    {after: '!'}, {after: 'A'.repeat(2049)}, {by: 'stack', after: Buffer.from('null').toString('base64url')}
  ]) {
    assert.throws(() => parseFacetQuery(input), {message: 'INVALID_QUERY', status: 400});
  }
});

test('group cursors preserve order-independent selection and bind both filters and grouping', async () => {
  const product = '\u0001'.repeat(300);
  const result = await browseFacets(pageFixture([
    {key: 'CWE-79', cve_count: 5}, {key: 'CWE-89', cve_count: 3}
  ]), {product, stack: 'web', by: 'cwe', limit: 1});
  assert.equal(result.schema, 'memz.cve.facets.v1');
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].cve_count, 5);
  assert.equal(result.total_cves, 7);
  assert.deepEqual(result.nodes[0].next_query, {product, stack: 'web', cwe: 'CWE-79'});
  assert.deepEqual(result.nodes[0].cve_query, {...result.nodes[0].next_query, by: 'cve'});
  assert.ok(result.next_after.length <= 2048);
  const next = {after: result.next_after, stack: 'web', product, by: 'cwe'};
  assert.equal(parseFacetQuery(next).cursor_key, 'CWE-79');
  for (const changes of [{by: 'service'}, {stack: 'other'}, {product: 'changed'}, {cwe: 'CWE-79'}]) {
    assert.throws(() => parseFacetQuery({...next, ...changes}), {message: 'INVALID_QUERY', status: 400});
  }
});

test('dimension chooser, deduplicated record links and pagination carry the selection', async () => {
  const pool = pageFixture();
  const first = await browseFacets(pool, {limit: 1});
  assert.equal(first.nodes.length, 1);
  assert.equal(first.nodes[0].kind, 'dimension');
  const next = await browseFacets(pool, {...first.next_query, limit: 10});
  assert.deepEqual([first.nodes[0].key, ...next.nodes.map(node => node.key)], ['cwe', 'service', 'stack']);
  assert.equal(next.next_query, null);
  const scoped = await browseFacets(pool, {cwe: 'CWE-79'});
  assert.deepEqual(scoped.nodes.map(node => node.next_query), [
    {cwe: 'CWE-79', by: 'service'}, {cwe: 'CWE-79', by: 'stack'}
  ]);
  assert.deepEqual(scoped.records_query, {cwe: 'CWE-79', by: 'cve'});
  const byAlias = await browseFacets(pool, {cwe: 'XSS', limit: 1});
  assert.equal(parseFacetQuery({...byAlias.next_query, cwe: 'CWE-79'}).cursor_key, 'service');
});
