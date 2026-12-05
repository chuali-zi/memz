'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {evaluate} = require('../../scripts/cve_bulletin_eval');
const fixture = require('../evaluation/bulletin-cases.json');

test('frozen queries have distinct IDs and reference documents in the pinned corpus', () => {
  const ids = new Set(fixture.documents.map(d => d.cve_id));
  assert.equal(ids.size, fixture.documents.length);
  assert.equal(new Set(fixture.cases.map(c => c.id)).size, fixture.cases.length);
  for (const c of fixture.cases) assert.ok(c.expected.every(id => ids.has(id)));
  for (const doc of fixture.documents) {
    assert.ok(doc.source.includes('/' + fixture.source_commit + '/'));
    assert.ok(doc.source.endsWith('/' + doc.cve_id + '.json'));
  }
});

test('official HTTP benchmark rejects model options before creating a database', async () => {
  await assert.rejects(evaluate({officialRepo: '.', model: 'decision-model'}), /local only/);
});

test('paired evaluation keeps candidates equal, accounts for empty lists and propagates availability failures', async () => {
  const echo = async (_query, documents) => ({
    ranking: documents, elapsed_ms: 2, usage: {input_tokens: 10, total_tokens: 12}
  });
  const options = {model: 'decision-model', pilot: true};
  const full = await evaluate(options, echo);
  assert.ok(full.model.completed_calls > 0);
  assert.deepEqual(full.model.local_on_compared_cases, full.model.reranked_on_compared_cases);
  assert.equal(full.model.compared_cases, full.selected_cases);
  assert.equal(full.model.total_tokens, full.model.completed_calls * 12);
  assert.equal(full.model.top1_delta_points, 0);

  let attempts = 0;
  const missing = await evaluate(options, async () => {
    attempts++;
    throw Object.assign(new Error('no access'), {code: 'MODEL_UNAVAILABLE', status: 401});
  });
  assert.equal(attempts, 1);
  assert.equal(missing.model.stopped.http_status, 401);
  assert.equal(missing.model.top1_delta_points, null);
  assert.equal(missing.model.completed_calls, 0);
  assert.deepEqual(missing.local, full.local);
});
