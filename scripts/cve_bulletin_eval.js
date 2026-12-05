'use strict';

const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {parseArgs} = require('node:util');
const {rankBulletins} = require('../cve/bulletin-text');
const {rerankPublic} = require('../cve/bulletin-model');
const fixture = require('../cve/evaluation/bulletin-cases.json');

function metrics(rows, column) {
  const positive = rows.filter(row => row.expected.length);
  const negative = rows.filter(row => !row.expected.length);
  const hit = (row, k) => row[column].slice(0, k).some(id => row.expected.includes(id));
  const ratio = (n, d) => d ? Number((n / d).toFixed(4)) : null;
  const missing = positive.filter(row => !hit(row, row[column].length));
  return {
    answerable: positive.length, unanswerable: negative.length,
    top1: ratio(positive.filter(row => hit(row, 1)).length, positive.length),
    top5: ratio(positive.filter(row => hit(row, 5)).length, positive.length),
    missing_reference: missing.map(row => row.id),
    no_answer_correct: ratio(negative.filter(row => !row[column].length).length, negative.length)
  };
}

function selectedCases({pilot, caseId}) {
  const cases = fixture.cases.filter(c => (!pilot || c.pilot) && (!caseId || c.id === caseId));
  if (!cases.length) throw new Error('No matching benchmark cases.');
  return cases;
}

async function evaluateOfficial(options, cases) {
  if (options.model) throw new Error('Official HTTP evaluation is local only.');
  const {temporaryDatabase} = require('../cve/test/temporary-db');
  const {importDocument} = require('../cve/store');
  const {createApp} = require('../cve/server');
  const {parseSoftwareInventory} = require('../cve/software-inventory');
  return temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
    const records = new Map();
    for (const doc of fixture.documents) {
      const [, year, seq] = doc.cve_id.split('-');
      const filename = `cves/${year}/${Math.floor(Number(seq) / 1000)}xxx/${doc.cve_id}.json`;
      const pinned = fixture.source_commit + ':' + filename;
      const raw = JSON.parse(execFileSync('git', ['-C', options.officialRepo, 'cat-file', 'blob', pinned], {encoding: 'utf8'}));
      if (raw.cveMetadata.cveId !== doc.cve_id) throw new Error('Pinned bulletin identity mismatch.');
      records.set(doc.cve_id, raw);
      await importDocument(pool, 'cvelist', raw, {sourceURL: doc.source});
    }
    // Match the fixed maintenance inventory in the HTTP smoke test.
    const inventory = parseSoftwareInventory({software: [{name: 'curl', version: '8.4.0'}]});
    const server = createApp(pool, inventory).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = 'http://127.0.0.1:' + server.address().port;
      const rows = [];
      for (const testcase of cases) {
        const started = performance.now();
        const response = await fetch(base + '/api/cve/search', {
          method: 'POST', headers: {'content-type': 'text/plain'}, body: testcase.query
        });
        if (!response.ok) throw new Error('HTTP search failed for ' + testcase.id + ': ' + response.status);
        const report = await response.json();
        const row = {id: testcase.id, expected: testcase.expected, local: report.items.map(i => i.cve_id),
          local_ms: +(performance.now() - started).toFixed(2)};
        for (const item of report.items) {
          const raw = records.get(item.cve_id);
          if (!raw || !item.observation_id || !item.matches.length) throw new Error('Unknown or uncited search result.');
          for (const match of item.matches) {
            if (match.excerpt === undefined) continue;
            const passage = match.pointer?.slice(1).split('/').reduce((value, key) => value?.[key], raw);
            if (!match.excerpt || typeof passage !== 'string' || !passage.includes(match.excerpt)) {
              throw new Error('Excerpt does not match pinned source for ' + item.cve_id);
            }
          }
        }
        if (options.pilot || options.caseId) row.evidence = report.items.map(i => ({
          cve_id: i.cve_id, title: i.title, source: i.source_url, observation_id: i.observation_id,
          matches: i.matches.map(({pointer, excerpt, match_reason}) => ({pointer, excerpt, match_reason}))
        }));
        rows.push(row);
      }
      return {mode: 'pinned_cve5_postgres_http', source_commit: fixture.source_commit,
        suite_sha256: createHash('sha256').update(JSON.stringify(fixture)).digest('hex'),
        documents: records.size, selected_cases: rows.length,
        scope: 'Rankings returned by POST /api/cve/search for the 11 pinned official records in a temporary test database. Top five displayed results only.',
        local: metrics(rows, 'local'), model: null, cases: rows};
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
}

async function evaluate(options, rerank = rerankPublic) {
  const {model} = options;
  const cases = selectedCases(options);
  if (options.officialRepo) return evaluateOfficial(options, cases);
  const documents = new Map(fixture.documents.map(d => [d.cve_id, d]));
  const rows = [];
  let stopReason;
  for (const testcase of cases) {
    const started = performance.now();
    const local = rankBulletins(testcase.query, fixture.documents).map(d => d.cve_id);
    const row = {id: testcase.id, expected: testcase.expected, local, local_ms: +(performance.now() - started).toFixed(2)};
    rows.push(row);
    if (!model || stopReason) continue;
    if (!local.length) {
      row.reranked = [];
      continue;
    }
    try {
      const reply = await rerank(testcase.query, local.map(id => documents.get(id)), {model, publicBenchmark: true});
      row.reranked = reply.ranking.map(d => d.cve_id);
      if (new Set(row.reranked).size !== local.length || row.reranked.length !== local.length
          || row.reranked.some(id => !local.includes(id))) throw new Error('MODEL_INVALID_RESPONSE');
      row.model_ms = reply.elapsed_ms;
      row.usage = reply.usage;
    } catch (err) {
      delete row.reranked;
      stopReason = {case: row.id, code: err.code || 'MODEL_FAILED', http_status: err.status ?? null};
    }
  }
  const compared = rows.filter(row => Array.isArray(row.reranked));
  const calls = compared.filter(row => row.usage);
  const localComparison = metrics(compared, 'local');
  const modelComparison = metrics(compared, 'reranked');
  const measurements = calls.map(row => row.model_ms).sort((a, b) => a - b);
  const total = key => calls.length && calls.every(row => Number.isFinite(row.usage[key]))
    ? calls.reduce((sum, row) => sum + row.usage[key], 0) : null;
  return {
    source_commit: fixture.source_commit, suite_sha256: createHash('sha256').update(JSON.stringify(fixture)).digest('hex'),
    scope: fixture.scope, documents: documents.size, selected_cases: rows.length,
    candidates: 'Both orderings receive the complete same local candidate set; an empty set skips the model.',
    local: metrics(rows, 'local'), model: model ? {
      name: model, completed_calls: calls.length, compared_cases: compared.length, stopped: stopReason || null,
      input_tokens: total('input_tokens'), total_tokens: total('total_tokens'),
      p95_ms: measurements.length ? measurements[Math.ceil(measurements.length * 0.95) - 1] : null,
      local_on_compared_cases: calls.length ? localComparison : null,
      reranked_on_compared_cases: calls.length ? modelComparison : null,
      top1_delta_points: calls.length && modelComparison.top1 !== null
        ? +((modelComparison.top1 - localComparison.top1) * 100).toFixed(2) : null
    } : null, cases: rows
  };
}

async function main() {
  const {values} = parseArgs({options: {model: {type: 'string'}, pilot: {type: 'boolean'},
    case: {type: 'string'}, 'official-repo': {type: 'string'}}});
  if (values.model && !['decision-model', 'qwen3-rerank'].includes(values.model)) throw new Error('Unknown model.');
  const result = await evaluate({model: values.model, pilot: values.pilot, caseId: values.case, officialRepo: values['official-repo']});
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.model?.stopped) process.exitCode = 2;
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = {evaluate};
