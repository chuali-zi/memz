'use strict';
const {createHash} = require('node:crypto');
const {CVE_ID} = require('./normalize');
const {stacks, weaknesses, servicePattern, publishedCondition} = require('./taxonomy');
const {transaction} = require('./store');

const dimensions = Object.freeze({stack: '技术栈 / 服务家族', service: '服务 / 组件', cwe: '漏洞类型（CWE）'});
const byKeys = [...Object.keys(dimensions), 'cve'];
const filterKeys = ['stack', 'service', 'product', 'cwe'];
const weakId = /^CWE-\d{1,10}$/;
const weaknessNames = new Map(Object.entries(weaknesses)
  .filter(([code]) => weakId.test(code)).map(([code, label]) => [label.toLowerCase(), code]));
for (const [name, code] of [['xss', 'CWE-79'], ['sql注入', 'CWE-89'], ['sql injection', 'CWE-89'], ['sqli', 'CWE-89']]) {
  weaknessNames.set(name, code);
}

function invalid() { throw Object.assign(new Error('INVALID_QUERY'), {status: 400}); }

function cursorScope(query) {
  const selection = [query.by || 'dimensions', ...filterKeys.map(key => query[key] ?? null)];
  return createHash('sha256').update(JSON.stringify(selection)).digest('base64url');
}
function validPageKey(by, key) {
  if (typeof key !== 'string') return false;
  switch (by) {
    case 'stack': return Object.hasOwn(stacks, key);
    case 'service': return servicePattern.test(key);
    case 'cwe': return weakId.test(key);
    case 'cve': return CVE_ID.test(key);
    default: return Object.hasOwn(dimensions, key);
  }
}
function parseFacetQuery(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const query = {limit: 10};
  for (const [key, field] of Object.entries(input)) {
    if (!['by', ...filterKeys, 'limit', 'after'].includes(key)) invalid();
    const value = key === 'limit' && Number.isInteger(field) ? String(field) : field;
    if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0') ||
        value.length > (key === 'after' ? 2048 : 300)) invalid();
    query[key] = value.trim();
  }
  if (query.by && !byKeys.includes(query.by)) invalid();
  if (query.stack && !Object.hasOwn(stacks, query.stack)) invalid();
  if (query.service && !servicePattern.test(query.service)) invalid();
  if (query.cwe) {
    query.cwe = weaknessNames.get(query.cwe.toLowerCase()) ?? query.cwe.toUpperCase();
    if (!weakId.test(query.cwe)) invalid();
  }
  if (!/^\d+$/.test(query.limit) || +query.limit < 1 || +query.limit > 50) invalid();
  query.limit = Number(query.limit);
  if (query.after) {
    try {
      const bytes = Buffer.from(query.after, 'base64url');
      if (bytes.toString('base64url') !== query.after) invalid();
      const cursor = JSON.parse(bytes.toString('utf8'));
      if (cursor.v !== 1 || cursor.scope !== cursorScope(query) ||
          !validPageKey(query.by, cursor.key)) invalid();
      query.cursor_key = cursor.key;
    } catch { invalid(); }
  }
  return query;
}

// A marginal tag and a source-scoped association are different evidence. Never
// infer an association by joining two tags on a shared CVE or observation ID.
function selection(query, grouping) {
  const service = query.service || query.stack || query.product || grouping === 'stack' || grouping === 'service';
  const weakness = query.cwe || grouping === 'cwe';
  const published = publishedCondition('f', 'f.state');
  // Every current bulletin has a projection row, including records without
  // usable tags. A catalog-wide count needs no tag expansion or raw JSON.
  if (!service && !weakness) {
    return {from: `FROM (SELECT source,source_id,cve_id,observation_id,state,NULL::text AS scope
      FROM cve.facets) f WHERE ${published}`, values: []};
  }
  const kind = weakness ? (service ? 'pair' : 'cwe') : 'service';
  const values = [];
  const where = [`f.kind='${kind}'`, published];
  for (const key of filterKeys) {
    if (!query[key]) continue;
    const param = '$' + values.push(query[key]);
    where.push(key === 'product' ? `f.product=lower(${param})` : `f.${key}=${param}`);
  }
  return {from: `FROM cve.catalog_memberships() f WHERE ${where.join(' AND ')}`, values};
}

function pageQuery(query) {
  const {by, cursor_key, limit} = query;
  const {from, values} = selection(query, by);
  const column = by === 'cve' ? 'cve_id' : by;
  const key = `f.${column} COLLATE "C"`;
  let scope = from + ` AND f.${column} IS NOT NULL`;
  if (cursor_key) scope += ` AND ${key} > $${values.push(cursor_key)} COLLATE "C"`;
  const bound = '$' + values.push(limit + 1);
  if (by === 'cve') {
    // Keep all citation fields from one matching membership; independent MINs
    // could assemble a source, observation and pointer from different rows.
    return {values, text: `SELECT DISTINCT ON (${key}) ${key} AS key,
      f.source, f.source_id, f.observation_id::text AS observation_id, f.scope
      ${scope} ORDER BY ${key}, f.observation_id, f.scope COLLATE "C" NULLS LAST LIMIT ${bound}`};
  }
  const identity = by === 'service' ? ', min(f.vendor) AS vendor, min(f.product) AS product, min(f.ecosystem) AS ecosystem' : '';
  return {values, text: `SELECT ${key} AS key, count(DISTINCT f.cve_id)::int AS cve_count${identity}
    ${scope} GROUP BY ${key} ORDER BY key LIMIT ${bound}`};
}

function groupNode(by, row, filters) {
  const next = {...filters, [by]: row.key};
  const node = {kind: by, key: row.key, cve_count: row.cve_count, next_query: next, cve_query: {...next, by: 'cve'}};
  if (by === 'service') {
    return {...node, label: row.product, product: row.product, vendor: row.vendor, ecosystem: row.ecosystem};
  }
  return {...node, label: by === 'stack' ? stacks[row.key] : weaknesses[row.key] || row.key};
}

async function browseFacets(pool, input = {}) {
  const query = parseFacetQuery(input);
  const {by, limit, after, cursor_key, ...filters} = query;
  const scopeQuery = by ? {...filters, by} : {...filters};
  return transaction(pool, async client => {
    const total = selection(query);
    const {rows: [count]} = await client.query(`SELECT count(DISTINCT f.cve_id)::int AS total ${total.from}`, total.values);
    let nodes;
    if (!by) {
      nodes = Object.keys(dimensions).sort().filter(key => !filters[key] && (!cursor_key || key > cursor_key))
        .map(key => ({kind: 'dimension', key, label: dimensions[key], next_query: {...filters, by: key}}));
    } else {
      const {rows} = await client.query(pageQuery(query));
      nodes = rows.map(row => {
        if (by !== 'cve') return groupNode(by, row, filters);
        return {kind: 'cve', key: row.key, cve_id: row.key, evidence: {
          source: row.source, source_id: row.source_id, observation_id: row.observation_id,
          observation_path: '/api/cve/observations/' + row.observation_id, scope: row.scope
        }};
      });
    }
    const more = nodes.length > limit;
    nodes = nodes.slice(0, limit);
    const nextAfter = more ? Buffer.from(JSON.stringify({
      v: 1, scope: cursorScope(query), key: nodes.at(-1).key
    })).toString('base64url') : null;
    return {schema: 'memz.cve.facets.v1', untrusted_data: true, query: {...scopeQuery, limit}, total_cves: count.total,
      nodes, records_query: {...filters, by: 'cve'}, next_after: nextAfter,
      next_query: more ? {...scopeQuery, limit, after: nextAfter} : null};
  }, {readOnly: true});
}

module.exports = {parseFacetQuery, browseFacets};
