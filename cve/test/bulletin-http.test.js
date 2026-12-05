'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createApp} = require('../server');
const {temporaryDatabase} = require('./temporary-db');
const {importDocument} = require('../store');
const {parseSoftwareInventory} = require('../software-inventory');
const sample = require('./fixtures/cve5.json');

test('read-only HTTP search returns a short evidence list for inventory, loose JSON and prose', {
  skip: !process.env.CVE_TEST_DATABASE_URL
}, async () => temporaryDatabase(process.env.CVE_TEST_DATABASE_URL, async pool => {
  const raw = structuredClone(sample);
  raw.containers.cna.descriptions = [{lang:'en', value:'A backup plugin stored passwords in diagnostic logs.'}];
  await importDocument(pool,'cvelist',raw);
  const {product:name,vendor} = raw.containers.cna.affected[0];
  const inventory = parseSoftwareInventory({software:[{name, vendor, version:'1.1.0'}]});
  const server = createApp(pool,inventory).listen(0,'127.0.0.1');
  try {
    await new Promise((resolve,reject)=>server.once('listening',resolve).once('error',reject));
    const post = (body, type='text/plain') => fetch('http://127.0.0.1:' + server.address().port + '/api/cve/search',
      {method:'POST', headers:{'content-type':type}, body});
    for (const body of [name + ' 1.1.0', JSON.stringify({登记项:{软件:name,当前:'1.1.0'}, schemaVersion:'2'}), '备份插件把密码写进日志']) {
      const res = await post(body);
      assert.equal(res.status,200);
      const data = await res.json();
      assert.deepEqual(data.items.map(i=>i.cve_id),[raw.cveMetadata.cveId]);
      assert.ok(data.items[0].matches[0].pointer.startsWith('/containers/cna/'));
      assert.ok(data.items[0].matches[0].match_reason);
      assert.equal(data.inputs[0].coverage,'not_verified');
    }
    const mixed = await (await post(JSON.stringify([{name},{问题:'备份插件把密码写进日志'}]), 'application/json')).json();
    assert.equal(mixed.items.length,1);
    assert.deepEqual(mixed.items[0].matches.map(m=>m.input_index),[0,1]);
    const gap = await (await post('1.1.0')).json();
    assert.equal(gap.inputs[0].reason,'software_name_needed');
    assert.deepEqual(gap.items,[]);
    assert.equal((await post('x'.repeat(16385))).status,413);
    assert.equal((await post('x','application/octet-stream')).status,415);
  } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
}));
