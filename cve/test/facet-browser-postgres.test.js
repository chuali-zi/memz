'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {temporaryDatabase} = require('./temporary-db');
const {importDocument} = require('../store');
const {browseFacets} = require('../facet-browser');
const {createApp} = require('../server');
const officialFixture = require('./fixtures/cve5.json');
const ghsaFixture = require('./fixtures/ghsa.json');
const nvdFixture = require('./fixtures/nvd.json');
const kevFixture = require('./fixtures/kev.json');

const first = 'CVE-2099-81001';
const second = 'CVE-2099-81002';
const ambiguous = 'CVE-2099-81003';
const weaknessOnly = 'CVE-2099-81004';

function container(products, weaknesses) {
  return {
    affected: products.map(product => ({vendor: 'Fixture', product, defaultStatus: 'affected'})),
    problemTypes: weaknesses.map(cweId => ({descriptions: [{lang: 'en', cweId}]}))
  };
}

function record(id, cna, adp = []) {
  const raw = structuredClone(officialFixture);
  raw.cveMetadata.cveId = id;
  raw.containers = {cna, adp};
  return raw;
}

test('public catalog facets preserve scoped evidence across pivots and record revisions', {
  skip: !process.env.CVE_TEST_DATABASE_URL, timeout: 120000
}, async t => {
  await temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
    const atlas = container(['Atlas'], ['CWE-89']);
    const beacon = container(['Beacon'], ['CWE-79']);
    const combined = record(first, atlas, [beacon, atlas]);
    const revised = record(second, atlas);
    await importDocument(pool, 'cvelist', combined);
    await importDocument(pool, 'circl', combined);
    await importDocument(pool, 'cvelist', revised);
    await importDocument(pool, 'cvelist', record(ambiguous, container(['Atlas', 'Beacon'], ['CWE-22'])));
    await importDocument(pool, 'cvelist', record(weaknessOnly, container([], ['CWE-79'])));
    const supplement = {...structuredClone(ghsaFixture), aliases: [second], database_specific: {cwe_ids: ['CWE-502']}};
    await importDocument(pool, 'ghsa', supplement);
    const browse = input => browseFacets(pool, input);
    const leaves = async input => (await browse({...input, by: 'cve'})).nodes.map(node => node.cve_id);
    const serviceList = await browse({by: 'service'});
    const service = serviceList.nodes.find(node => node.product === 'atlas')?.key;
    assert.match(service, /^[a-f0-9]{64}$/);

    await t.test('both root dimensions are selectable and branch counts refer to distinct CVEs', async () => {
      const root = await browse({});
      const dimensions = new Map(root.nodes.map(node => [node.key, node.next_query]));
      assert.deepEqual(dimensions.get('service'), {by: 'service'});
      assert.deepEqual(dimensions.get('cwe'), {by: 'cwe'});
      assert.deepEqual(dimensions.get('stack'), {by: 'stack'});
      assert.equal(root.total_cves, 4);
      assert.equal(serviceList.nodes.find(node => node.key === service).cve_count, 3);
      const weaknesses = await browse(dimensions.get('cwe'));
      assert.equal(weaknesses.nodes.find(node => node.key === 'CWE-89').cve_count, 2);
      assert.deepEqual(await leaves({cwe: 'CWE-22'}), [ambiguous]);
      assert.deepEqual(await leaves({cwe: 'CWE-79'}), [first, weaknessOnly]);
      assert.deepEqual(await leaves({}), [first, second, ambiguous, weaknessOnly]);
    });

    await t.test('following both directions over HTTP reaches identical CVE IDs, evidence and counts', async () => {
      const server = createApp(pool).listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
      try {
        const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/cve/facets?';
        async function get(input) {
          const response = await fetch(endpoint + new URLSearchParams(input));
          assert.equal(response.status, 200);
          return response.json();
        }
        const servicePivot = await get({service, by: 'cwe'});
        const sql = servicePivot.nodes.find(node => node.key === 'CWE-89');
        const weaknessPivot = await get({cwe: 'CWE-89', by: 'service'});
        const component = weaknessPivot.nodes.find(node => node.key === service);
        assert.equal(sql.cve_count, 2);
        assert.equal(component.cve_count, 2);
        const fromService = await get(sql.cve_query);
        const fromWeakness = await get(component.cve_query);
        assert.deepEqual(fromService.nodes, fromWeakness.nodes);
        assert.equal(fromService.total_cves, 2);
        assert.deepEqual(fromService.nodes.map(node => node.cve_id), [first, second]);
        for (const node of fromService.nodes) {
          const evidence = await pool.query('SELECT raw FROM cve.observations WHERE id=$1', [node.evidence.observation_id]);
          const raw = evidence.rows[0].raw;
          assert.equal(raw.cveMetadata.cveId, node.cve_id);
          const publisher = node.evidence.scope.slice(1).split('/').reduce((value, key) => value[key], raw);
          assert.equal(publisher.affected[0].product, 'Atlas');
          assert.equal(publisher.problemTypes[0].descriptions[0].cweId, 'CWE-89');
        }
      } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    });

    await t.test('a shared bulletin or ambiguous scope creates no component–weakness edge', async () => {
      assert.deepEqual(await leaves({service, cwe: 'CWE-79'}), []);
      assert.deepEqual(await leaves({service, cwe: 'CWE-22'}), []);
      assert.deepEqual(await leaves({service, cwe: 'CWE-502'}), []);
      assert.deepEqual(await leaves({product: 'beacon', cwe: 'CWE-89'}), []);
      assert.deepEqual(await leaves({product: 'beacon', cwe: 'CWE-79'}), [first]);
      assert.deepEqual(await leaves({cwe: 'CWE-502'}), [second]);
      const byStack = await browse({cwe: 'CWE-502', by: 'stack'});
      assert.deepEqual(byStack.nodes.map(node => [node.key, node.cve_count]), [['javascript', 1]]);
      assert.deepEqual(await leaves({stack: 'other', cwe: 'CWE-502'}), []);
    });

    await t.test('cursor pages retain their scope and do not repeat counts or leaves', async () => {
      for (const query of [{by: 'service'}, {by: 'cwe'}, {by: 'cve', service}]) {
        const all = await browse(query);
        const page1 = await browse({...query, limit: '1'});
        assert.ok(page1.next_after);
        await assert.rejects(() => browse({by: 'cve', cwe: 'CWE-89', after: page1.next_after}), /INVALID_QUERY/);
        const keys = [];
        let page = page1;
        while (page) {
          assert.equal(page.total_cves, all.total_cves);
          keys.push(...page.nodes.map(node => node.key));
          assert.ok(keys.length <= all.nodes.length);
          page = page.next_query ? await browse(page.next_query) : null;
        }
        assert.deepEqual(keys, all.nodes.map(node => node.key));
      }
    });

    await t.test('schema upgrade reconstructs scoped memberships from stored observations and is rerunnable', async () => {
      const migration = await fs.readFile(path.resolve(__dirname, '../../db/cve_schema.sql'), 'utf8');
      const historyBefore = (await pool.query('SELECT id, sha256 FROM cve.observations ORDER BY id')).rows;
      // Recreate the pre-catalog projection shape in this disposable database.
      await pool.query('ALTER TABLE cve.facets DROP COLUMN catalog_scope');
      for (let pass = 0; pass < 2; pass++) {
        await pool.query(migration);
        assert.deepEqual(await leaves({service, cwe: 'CWE-89'}), [first, second]);
        assert.deepEqual(await leaves({service, cwe: 'CWE-79'}), []);
        assert.deepEqual(await leaves({service, cwe: 'CWE-22'}), []);
      }
      assert.deepEqual((await pool.query('SELECT id, sha256 FROM cve.observations ORDER BY id')).rows, historyBefore);
    });

    await t.test('source revisions replace current associations and withdrawal suppresses supplemental copies', async () => {
      const original = (await browse({by: 'cve', service, cwe: 'CWE-89'})).nodes.find(node => node.cve_id === second).evidence;
      revised.cveMetadata.dateUpdated = '2099-01-10T00:00:00Z';
      revised.containers.cna = container(['Atlas'], ['CWE-79']);
      const updated = await importDocument(pool, 'cvelist', revised);
      assert.equal(updated.updated, 1);
      assert.equal((await importDocument(pool, 'cvelist', revised)).unchanged, 1);
      assert.deepEqual(await leaves({service, cwe: 'CWE-89'}), [first]);
      assert.deepEqual(await leaves({service, cwe: 'CWE-79'}), [second]);
      const historical = await pool.query('SELECT raw FROM cve.observations WHERE id=$1', [original.observation_id]);
      assert.equal(historical.rows[0].raw.containers.cna.problemTypes[0].descriptions[0].cweId, 'CWE-89');
      revised.cveMetadata.dateUpdated = '2099-01-11T00:00:00Z';
      revised.cveMetadata.state = 'REJECTED';
      revised.containers = {cna: {rejectedReasons: [{lang: 'en', value: 'Synthetic withdrawal'}]}};
      await importDocument(pool, 'cvelist', revised);
      assert.deepEqual(await leaves({cwe: 'CWE-502'}), []);
      assert.deepEqual(await leaves({}), [first, ambiguous, weaknessOnly]);
    });

    await t.test('a partially named product list cannot supply a unique component for a weakness', async () => {
      const partial = container(['NamedFixture', 'n/a'], ['CWE-416']);
      await importDocument(pool, 'cvelist', record('CVE-2099-81005', partial));
      assert.deepEqual(await leaves({product: 'namedfixture'}), ['CVE-2099-81005']);
      assert.deepEqual(await leaves({cwe: 'CWE-416'}), ['CVE-2099-81005']);
      assert.deepEqual(await leaves({product: 'namedfixture', cwe: 'CWE-416'}), []);
    });

    await t.test('a publisher naming an unaffected component does not classify it under the weakness', async () => {
      const id = 'CVE-2099-81006';
      const declaration = container(['EngineFixture', 'LibraryFixture'], ['CWE-79']);
      declaration.affected[1].defaultStatus = 'unaffected';
      await importDocument(pool, 'cvelist', record(id, declaration));
      assert.deepEqual(await leaves({product: 'enginefixture', cwe: 'CWE-79'}), [id]);
      assert.deepEqual(await leaves({product: 'libraryfixture', cwe: 'CWE-79'}), []);
      assert.deepEqual(await leaves({product: 'libraryfixture'}), [id]);
      const changed = record(id, declaration);
      changed.cveMetadata.dateUpdated = '2099-01-20T00:00:00Z';
      declaration.affected[1].versions = [{version: '1', status: 'unaffected', changes: [{at: '2', status: 'affected'}]}];
      await importDocument(pool, 'cvelist', changed);
      assert.deepEqual(await leaves({product: 'enginefixture', cwe: 'CWE-79'}), []);
      assert.deepEqual(await leaves({product: 'libraryfixture', cwe: 'CWE-79'}), []);
    });
  });
});

test('supplemental publishers supply source-specific citations without manufacturing pairs across GHSA aliases', {
  skip: !process.env.CVE_TEST_DATABASE_URL, timeout: 120000
}, async () => {
  await temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
    const nvdDocument = nvdFixture.vulnerabilities[0].cve;
    const kevDocument = kevFixture.vulnerabilities[0];
    const inputs = [
      ['nvd', {...nvdDocument, id: 'CVE-2099-82001'}, '/weaknesses'],
      ['nvd', {cve: {...nvdDocument, id: 'CVE-2099-82002'}}, '/cve/weaknesses'],
      ['kev', {...kevDocument, cveID: 'CVE-2099-82003'}, '/cwes'],
      ['ghsa', {...ghsaFixture, aliases: ['CVE-2099-82004']}, '/database_specific/cwe_ids']
    ];
    for (const [source, raw] of inputs) await importDocument(pool, source, raw);
    const grouped = {...ghsaFixture, id: 'GHSA-5678-9cfg-hjmp', aliases: ['CVE-2099-82005', 'CVE-2099-82006']};
    await importDocument(pool, 'ghsa', grouped);
    const product = 'examplewidget', cwe = 'CWE-89';
    const associations = await browseFacets(pool, {by: 'cve', product, cwe});
    assert.equal(associations.total_cves, 4);
    assert.deepEqual(associations.nodes.map(node => node.cve_id),
      ['CVE-2099-82001','CVE-2099-82002','CVE-2099-82003','CVE-2099-82004']);
    for (const [index, node] of associations.nodes.entries()) {
      const [source, original, pointer] = inputs[index];
      assert.equal(node.evidence.source, source);
      assert.equal(node.evidence.scope, pointer);
      const {rows: [observation]} = await pool.query('SELECT raw FROM cve.observations WHERE id=$1', [node.evidence.observation_id]);
      assert.deepEqual(observation.raw, original);
      const declaration = pointer.slice(1).split('/').reduce((value, key) => value[key], observation.raw);
      assert.ok(Array.isArray(declaration) && JSON.stringify(declaration).includes(cwe));
    }
    for (const dimension of [{product}, {cwe}]) {
      const marginal = await browseFacets(pool, {...dimension, by: 'cve'});
      assert.equal(marginal.total_cves, 6);
      assert.deepEqual(marginal.nodes.slice(-2).map(node => node.cve_id), grouped.aliases);
    }
  });
});
