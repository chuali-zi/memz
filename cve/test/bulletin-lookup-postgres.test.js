'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {temporaryDatabase} = require('./temporary-db');
const fixture = require('./fixtures/cve5.json');
const {importDocument, checkpoint} = require('../store');
const {CHECKPOINT} = require('../managed-sync');
const {parseSoftwareInventory} = require('../software-inventory');
const {findBulletins, reviewRegisteredComponent} = require('../bulletin-lookup');

const database = process.env.CVE_TEST_DATABASE_URL;
const pg = {skip: !database, timeout: 90000};
function record(sequence) {
  const raw = structuredClone(fixture);
  raw.cveMetadata.cveId = 'CVE-2099-' + sequence;
  return raw;
}
function resolve(root, pointer) {
  return pointer.slice(1).split('/').reduce((value, key) => value[key], root);
}

test('lookup rejects unsupported input before accessing the database', async () => {
  await assert.rejects(findBulletins(null, 'x'.repeat(4097)), /INVALID_DESCRIPTION/);
  await assert.rejects(reviewRegisteredComponent(null, {name:'Widget'}), /REGISTERED_COMPONENT_REQUIRED/);
});

test('public text is ranked before cutoff, binds an ADP quotation and retains the original revision', pg, async () => {
  await temporaryDatabase(database, async pool => {
    for (let i = 0; i < 50; i++) {
      const raw = record(30000 + i);
      raw.containers.cna.title = 'Backup notification';
      raw.containers.cna.descriptions = [{lang:'en', value:'A backup was unavailable.'}];
      await importDocument(pool, 'cvelist', raw);
    }
    const best = record(40000);
    best.containers.cna.title = 'Routine bulletin';
    best.containers.cna.descriptions = [];
    best.containers.adp[0].descriptions = [{lang:'en', value:'A backup plugin records passwords in diagnostic logs.'}];
    await importDocument(pool, 'cvelist', best);
    const rejected = record(40001);
    rejected.cveMetadata.state = 'REJECTED';
    rejected.containers.cna.rejectedReasons = best.containers.adp[0].descriptions;
    await importDocument(pool, 'cvelist', rejected);
    await checkpoint(pool, CHECKPOINT, {completed:{verified:true,commit:'baseline'},pending:{commit:'next'}});
    const outcome = await findBulletins(pool, '备份插件的密码出现在日志');
    assert.equal(outcome.coverage, 'partial_update');
    assert.equal(outcome.last_verified_commit, 'baseline');
    assert.equal(outcome.candidates_truncated, true);
    assert.equal(outcome.candidates_examined, outcome.candidate_limit);
    assert.equal(outcome.results_truncated, true);
    assert.equal(outcome.result_limit, 5);
    assert.equal(outcome.items.length, outcome.result_limit);
    const hit = outcome.items[0];
    assert.equal(hit.cve_id, best.cveMetadata.cveId);
    assert.equal(hit.excerpt_pointer, '/containers/adp/0/descriptions/0/value');
    assert.ok(hit.matched_terms.includes('passwords'));
    assert.match(hit.match_reason, /passwords/);
    assert.ok(!outcome.items.some(item => item.cve_id === rejected.cveMetadata.cveId));
    best.cveMetadata.dateUpdated = '2099-05-01T00:00:00Z';
    best.containers.adp[0].descriptions[0].value = 'Corrected publication.';
    await importDocument(pool, 'cvelist', best);
    const {rows:[original]} = await pool.query('SELECT raw,sha256 FROM cve.observations WHERE id=$1', [hit.observation_id]);
    assert.equal(hit.sha256, original.sha256);
    assert.ok(resolve(original.raw, hit.excerpt_pointer).includes(hit.excerpt));
    const updated = await findBulletins(pool, '备份插件的密码出现在日志');
    assert.ok(!updated.items.some(item => item.cve_id === best.cveMetadata.cveId));
    assert.deepEqual((await findBulletins(pool, '1.24.0')).items, []);
  });
});

test('registered component review resolves the raw product, version and patch link, including package names', pg, async () => {
  await temporaryDatabase(database, async pool => {
    const official = record(41000);
    official.containers.cna.affected[0].product = 'NGINX Open Source';
    official.containers.cna.affected[0].vendor = 'F5';
    await importDocument(pool, 'cvelist', official);
    const excluded = structuredClone(official);
    excluded.cveMetadata.cveId = 'CVE-2099-42000';
    excluded.cveMetadata.dateUpdated = '2099-02-01T00:00:00Z';
    excluded.containers.cna.affected[0].versions[0].status = 'unaffected';
    await importDocument(pool, 'cvelist', excluded);
    const insufficient = structuredClone(official);
    insufficient.cveMetadata.cveId = 'CVE-2099-42001';
    insufficient.cveMetadata.dateUpdated = '2099-03-01T00:00:00Z';
    insufficient.containers.cna.affected[0].versions = [];
    delete insufficient.containers.cna.affected[0].defaultStatus;
    await importDocument(pool, 'cvelist', insufficient);
    const unrelated = record(41001);
    unrelated.containers.cna.affected[0].product = 'NGINX Open Source';
    unrelated.containers.cna.affected[0].vendor = 'Other group';
    await importDocument(pool, 'cvelist', unrelated);
    const registry = record(41002);
    Object.assign(registry.containers.cna.affected[0], {
      packageName:'sample-package', collectionURL:'https://registry.npmjs.org'
    });
    await importDocument(pool, 'cvelist', registry);
    const [component, packageItem] = parseSoftwareInventory({software:[
      {name:'nginx',vendor:'F5',version:'1.1.0'}, {name:'sample-package',version:'1.1.0',ecosystem:'npm'}
    ]}).components;
    const report = await reviewRegisteredComponent(pool, component);
    assert.deepEqual(report.items.map(item => item.cve_id),
      [excluded.cveMetadata.cveId, official.cveMetadata.cveId, insufficient.cveMetadata.cveId]);
    assert.deepEqual(report.items.map(item => item.status), ['unaffected', 'affected', 'unknown']);
    assert.equal(report.input_pointer, '/software/0');
    const item = report.items[1];
    assert.equal(item.status, 'affected');
    assert.match(item.match_reason, /1\.1\.0.*受影响/);
    assert.equal(resolve(official, item.statements[0].pointer).product, 'NGINX Open Source');
    assert.equal(resolve(official, item.references[0].pointer).url, item.references[0].url);
    const packageReport = await reviewRegisteredComponent(pool, packageItem);
    assert.deepEqual(packageReport.items.map(item => item.cve_id), [registry.cveMetadata.cveId]);
    assert.equal(packageReport.items[0].statements[0].identity_match, 'package');
    assert.equal(packageReport.items[0].status, 'affected');
  });
});
