'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {rerankPublic} = require('../bulletin-model');

const documents = [
  {cve_id: 'CVE-2099-1001', title: 'Test A', description: 'Log entry', inventory: 'private fixture'},
  {cve_id: 'CVE-2099-1002', title: 'Test B', description: 'Text display'}
];
const options = {apiKey: 'test-only', workspace: 'ws-sample', region: 'cn-beijing', publicBenchmark: true};
const reply = data => async () => ({ok: true, json: async () => data});

test('decision model sends anonymous public text and maps question indices back to the original CVEs', async () => {
  const out = await rerankPublic('display', documents, {...options, model: 'decision-model',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://ws-sample.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
      assert.equal(request.redirect, 'error');
      assert.doesNotMatch(request.body, /private fixture|CVE-2099/);
      const data = JSON.parse(request.body);
      assert.equal(data.questions.match.type, 'choice');
      assert.match(data.questions.match.criteria.d1, /Text display/);
      return {ok: true, json: async () => ({answers: {match: {probabilities: {d0: 0.1, d1: 0.9}}}, usage: {input_tokens: 42}})};
    }});
  assert.deepEqual(out.ranking.map(d => d.cve_id), documents.map(d => d.cve_id).reverse());
  assert.deepEqual(out.usage, {input_tokens: 42, total_tokens: 42});
});

test('reranker maps scorer indices, rejects invalid and incomplete orderings', async () => {
  const model = 'qwen3-rerank';
  const results = [{index: 1, relevance_score: 0.9}, {index: 0, relevance_score: 0.1}];
  const out = await rerankPublic('display', documents, {...options, model,
    fetchImpl: reply({output: {results}, usage: {total_tokens: 25}})});
  assert.equal(out.ranking[0].cve_id, documents[1].cve_id);
  assert.equal(out.usage.total_tokens, 25);
  for (const invalid of [[], [results[0], results[0]], [null, null], [{index: 5, relevance_score: 0.2}, results[1]]]) {
    await assert.rejects(rerankPublic('q', documents, {...options, model, fetchImpl: reply({output: {results: invalid}})}),
      {code: 'MODEL_INVALID_RESPONSE'});
  }
});

test('refuses subscription credentials in unattended evaluations and invalid endpoint configuration', async () => {
  const fetchImpl = () => assert.fail('no network expected');
  for (const [changes, code] of [
    [{publicBenchmark: false}, 'MODEL_INPUT_INVALID'], [{apiKey: 'sk-sp-test'}, 'MODEL_INTERACTIVE_KEY'],
    [{workspace: 'test.evil'}, 'MODEL_CONFIGURATION_INVALID'], [{workspace: ''}, 'MODEL_WORKSPACE_REQUIRED'],
    [{region: 'invalid'}, 'MODEL_CONFIGURATION_INVALID'], [{apiKey: ''}, 'MODEL_KEY_REQUIRED']
  ]) {
    await assert.rejects(rerankPublic('q', documents, {...options, ...changes, fetchImpl}), {code});
  }
});

test('rejects unexpected model scores and reports provider status without response text', async () => {
  await assert.rejects(rerankPublic('q', documents.slice(0, 1), {...options, fetchImpl: reply({answers: {match: {noul: 2}}})}),
    {code: 'MODEL_INVALID_RESPONSE'});
  await assert.rejects(rerankPublic('q', documents, {...options, fetchImpl: async () => ({ok: false, status: 429})}),
    {code: 'MODEL_UNAVAILABLE', status: 429, message: 'MODEL_UNAVAILABLE'});
});
