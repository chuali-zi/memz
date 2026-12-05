'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {rankBulletins, bulletinSearchTerms} = require('../bulletin-text');

const bulletins = [
  {cve_id: 'CVE-2099-1001', title: 'Diagnostic record',
    description: 'The backup plugin records credentials in diagnostic logs.'},
  {cve_id: 'CVE-2099-1002', title: 'Generation error',
    description: 'Generating a backup could corrupt the archive.'},
  {cve_id: 'CVE-2099-1003', title: 'Daily bulletin',
    description: 'A display issue can obscure the certificate list.'}
];

test('Chinese descriptions rank a matching English bulletin and quote its actual passage', () => {
  const results = rankBulletins('备份插件好像会把密码写进日志，名字忘了', bulletins);
  assert.deepEqual(results.map(item => item.cve_id), ['CVE-2099-1001', 'CVE-2099-1002']);
  assert.deepEqual(results[0].matched_terms, ['backup', 'plugin', 'credentials', 'logs']);
  assert.equal(results[0].excerpt, bulletins[0].description);
  assert.ok(results[0].score > results[1].score);
});

test('recall terms cover local matches in both languages and preserve arbitrary topical words', () => {
  const terms = bulletinSearchTerms('Bicycle 密码日志');
  for (const expected of ['bicycle', '密码', 'passwords', 'credentials', '日志', 'logging']) {
    assert.ok(terms.includes(expected), expected);
  }
  assert.equal(terms.length, new Set(terms).size);
  const long = Array.from({length: 80}, (_, i) => `word${i}`).join(' ');
  assert.ok(bulletinSearchTerms(long).length <= 64);
  assert.deepEqual(bulletinSearchTerms('版本 v1.2.0'), []);
});

test('choose an actual quotation near matches late in a long description', () => {
  const doc = {cve_id: 'CVE-2099-1004', title: 'Reference', description:
    'Background statement. '.repeat(70) + 'CERTIFICATES are cached incorrectly during renewal. ' + 'Another sentence. '.repeat(32)};
  const [result] = rankBulletins('certificate cache', [doc]);
  assert.deepEqual(result.matched_terms, ['CERTIFICATES', 'cached']);
  assert.ok(result.excerpt.includes('CERTIFICATES are cached'));
  assert.ok(doc.description.includes(result.excerpt));
  assert.ok(result.excerpt.length <= 280);
});

test('literal or Chinese text can be matched in a title independently of the description', () => {
  const doc = {cve_id: 'CVE-2099-1005', title: 'Pineapple 缓存', description: '发布说明'};
  const [result] = rankBulletins('pineapple cache', [doc]);
  assert.equal(result.cve_id, doc.cve_id);
  assert.equal(result.excerpt, doc.title);
  assert.equal(result.score, 1);
});

test('empty, generic, unknown, and numeric-only queries produce no invented matches', () => {
  for (const query of ['', 'the software vulnerability', '版本 1.2.0', 'cobblestone']) {
    assert.deepEqual(rankBulletins(query, bulletins), []);
  }
});

test('ties are ordered reproducibly and duplicate CVE numbers appear only once', () => {
  const duplicates = [{...bulletins[0], cve_id: 'CVE-2099-1009'}, bulletins[0], bulletins[0]];
  const first = rankBulletins('backup plugin', duplicates);
  assert.deepEqual(first.map(item => item.cve_id), ['CVE-2099-1001', 'CVE-2099-1009']);
  assert.deepEqual(rankBulletins('backup plugin', [...duplicates].reverse()), first);
});
