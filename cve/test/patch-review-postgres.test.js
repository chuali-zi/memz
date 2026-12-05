'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {temporaryDatabase} = require('./temporary-db');
const {importDocument} = require('../store');
const {parseAdvisories, reviewInventory} = require('../patch-review');
const fixture = require('./fixtures/cve5.json');

const exec = promisify(execFile);
const cli = path.resolve(__dirname, '../../scripts/cve_cli.js');
async function inventoryFile(t, content) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memz-patch-test-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'software.json');
  await fs.writeFile(file, JSON.stringify(content));
  return file;
}

test('bulletin inputs normalize and deduplicate explicit IDs and bound work before opening a transaction', async () => {
  assert.deepEqual(parseAdvisories(' cve-2024-12345,CVE-2024-12345 '), ['CVE-2024-12345']);
  for (const input of ['', 'CVE-unknown', 'https://example.invalid', 'CVE-2024-12345,']) {
    assert.throws(() => parseAdvisories(input), /INVALID_ADVISORY_IDS/);
  }
  const ids = Array.from({length: 11}, (_, i) => 'CVE-2099-' + (51000 + i));
  const components = Array.from({length: 100}, () => ({name: 'Widget'}));
  await assert.rejects(reviewInventory(null, {components}, ids), /INVENTORY_REVIEW_TOO_LARGE/);
});

test('patch review rejects a nonlocal database before sending inventory', async t => {
  const file = await inventoryFile(t, {software: ['ExampleWidget 1.1.0']});
  await assert.rejects(exec(process.execPath, [cli, 'patch-review', '--file', file],
    {env: {...process.env, CVE_DATABASE_URL: 'postgres://example.invalid/test'}, windowsHide: true}),
  error => error.code === 1 && error.stderr.trim() === 'INVENTORY_DATABASE_MUST_BE_LOCAL' && error.stdout === '');
});

test('inventory CLI checks every named bulletin in order across database batches, including withdrawn and missing records',
  {skip: !process.env.CVE_TEST_DATABASE_URL, timeout: 90000}, async t => {
    await temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
      for (let i = 0; i < 11; i++) {
        const raw = structuredClone(fixture);
        raw.cveMetadata.cveId = 'CVE-2099-' + (50001 + i);
        // Nine older rows explicitly exclude the inventory version.
        if (i < 9) raw.containers.cna.affected[0].versions[0].lessThan = '1.1.0';
        if (i === 10) raw.cveMetadata.state = 'REJECTED';
        await importDocument(pool, 'cvelist', raw);
      }
      const registry = structuredClone(fixture);
      registry.cveMetadata.cveId = 'CVE-2099-50100';
      registry.containers.cna.affected[0].packageName = 'example-package';
      registry.containers.cna.affected[0].product = 'Different display name';
      registry.containers.cna.affected[0].collectionURL = 'https://registry.npmjs.org';
      await importDocument(pool, 'cvelist', registry);

      const file = await inventoryFile(t, {software: ['ExampleWidget 1.1.0',
        {name: 'ExampleWidget', version: '1.1.0', vendor: 'ExampleVendor'},
        {name: 'ExampleWidget', version: '1.1.0', vendor: 'Other company'},
        {name: 'example-package', version: '1.1.0', ecosystem: 'npm'}, 'UnknownWidget 1.0.0']});
      const ids = Array.from({length: 11}, (_, i) => 'CVE-2099-' + (50001 + i)).reverse();
      ids.push('CVE-2099-50100', 'CVE-2099-88888');
      const {stdout} = await exec(process.execPath, [cli, 'patch-review', '--file', file, '--advisories', ids.join(',')],
        {env: {...process.env, CVE_DATABASE_URL: pool.options.connectionString}, windowsHide: true});
      const report = JSON.parse(stdout);
      assert.equal(report.coverage, 'not_verified');
      assert.equal(report.last_verified_commit, null);
      const [short, named, otherVendor, npm, absent] = report.reviews;
      assert.deepEqual(short.advisories.map(a => a.cve_id), ids);
      assert.equal(short.advisories[0].source_state, 'REJECTED');
      assert.equal(short.advisories[0].status, 'unknown');
      assert.equal(short.advisories[1].reason, 'vendor_required');
      assert.equal(short.advisories[1].statements[0].version_relation, 'affected');
      assert.equal(short.advisories.at(-1).reason, 'advisory_not_in_local_official_records');
      assert.equal(named.advisories.filter(a => a.status === 'unaffected').length, 9);
      const sample = named.advisories[1];
      assert.equal(sample.status, 'affected');
      assert.equal(sample.references[0].url, fixture.containers.cna.references[0].url);
      const {rows: [original]} = await pool.query('SELECT raw,sha256 FROM cve.observations WHERE id=$1', [sample.observation_id]);
      assert.equal(original.raw.cveMetadata.cveId, sample.cve_id);
      assert.equal(original.sha256, sample.sha256);
      assert.equal(otherVendor.advisories[1].reason, 'vendor_mismatch');
      assert.equal(npm.advisories.at(-2).status, 'affected');
      assert.equal(absent.advisories[1].reason, 'no_matching_product');

      const bom = await inventoryFile(t, {bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
        components: [{type: 'application', 'bom-ref': 'primary', name: 'ExampleWidget', version: '1.1.0'},
          {type: 'library', 'bom-ref': 'other', name: 'AnotherWidget', version: '2.0.0'}],
        vulnerabilities: [{id: 'CVE-2099-50010', affects: [{ref: 'primary'}]}]});
      const run = await exec(process.execPath, [cli, 'patch-review', '--file', bom],
        {env: {...process.env, CVE_DATABASE_URL: pool.options.connectionString}, windowsHide: true});
      const linked = JSON.parse(run.stdout).reviews;
      assert.deepEqual(linked[0].advisories.map(a => a.cve_id), ['CVE-2099-50010']);
      assert.equal(linked[1].review_status, 'advisory_ids_required');
      assert.deepEqual(linked[1].advisories, []);
    });
  });
