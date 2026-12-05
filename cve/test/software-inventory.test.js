'use strict';
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {parseSoftwareInventory, readSoftwareInventory} = require('../software-inventory');

test('owned software lines preserve order, compound names and unknown identity', () => {
  const result = parseSoftwareInventory({software:['nginx 1.24.0', 'Apache HTTP Server 2.4.61',
    'Visual Studio 2022', {name:'Example', version:'17', vendor:'Vendor', ecosystem:'Maven'},
    {banner:'Server: nginx'}, 'HTTP/1.1 200 OK', 'nginx/1.24.0', 'https://example.invalid']});
  assert.equal(result.format, 'software');
  assert.equal(Object.hasOwn(result, 'input_sha256'), false);
  const items = result.components;
  assert.deepEqual(items.map(c => c.input_pointer), items.map((_, i) => '/software/' + i));
  assert.ok(items.every(c => !Object.hasOwn(c, 'bom_ref')));
  assert.deepEqual(items.slice(0,4).map(c=>[c.name,c.version]), [
    ['nginx','1.24.0'], ['Apache HTTP Server','2.4.61'], ['Visual Studio 2022',null], ['Example','17']
  ]);
  assert.equal(items[0].requires_identity_review, false);
  assert.equal(items[0].vendor, null);
  assert.equal(items[3].ecosystem, 'maven');
  assert.deepEqual(items[3].gaps, []);
  for (const item of items.slice(4)) {
    assert.equal(item.name, null);
    assert.equal(item.requires_identity_review, true);
    assert.ok(item.gaps.includes('unrecognized_entry'));
  }
});

test('CycloneDX 1.5 and 1.6 visit the primary component and nested software, omitting services and tools', () => {
  for (const specVersion of ['1.5','1.6']) {
    const doc = {bomFormat:'CycloneDX', specVersion, metadata:{
      component:{type:'application',name:'API',version:'2'},
      tools:{components:[{type:'application',name:'Generator'}]}
    }, components:[
      {type:'device',name:'Test unit',components:[{type:'library',group:'@team',name:'http',
        purl:'pkg:npm/%40team/http@2.0.1',supplier:{name:'Reseller'}}]},
      {type:'framework',name:'Example',purl:'pkg:generic/Example@3'}
    ],services:[{name:'Online service',endpoints:['https://example.invalid']}]};
    const result = parseSoftwareInventory(doc);
    assert.equal(result.format, 'cyclonedx');
    assert.equal(result.spec_version, specVersion);
    assert.deepEqual(result.components.map(c=>c.name), ['API','@team/http','Example']);
    assert.deepEqual(result.components.map(c=>c.version), ['2','2.0.1','3']);
    assert.equal(result.components[1].vendor, null);
    assert.equal(result.components[1].ecosystem, 'npm');
    assert.equal(result.components[2].ecosystem, null);
    assert.ok(result.components.every(c=>!c.requires_identity_review));
  }
});

test('CycloneDX conflicts and distribution qualifiers require identity review, including for common package names', () => {
  const input = [
    ['pkg:npm/tool@2.0.0','purl_version_conflict'],
    ['pkg:npm/other@1.0.0','purl_identity_conflict'],
    ['pkg:npm/tool@1.0.0?arch=x86_64','purl_qualifiers_unassessed'],
    ['pkg:npm/tool@1.0.0#lib','purl_qualifiers_unassessed'],
    ['pkg:npm/%ff','invalid_purl']
  ];
  const result = parseSoftwareInventory({bomFormat:'CycloneDX',specVersion:'1.6',
    components:input.map(([purl])=>({type:'library', name:'tool', version:'1.0.0', purl}))});
  for (const [i, item] of result.components.entries()) {
    assert.equal(item.version,null);
    assert.equal(item.requires_identity_review,true);
    assert.ok(item.gaps.includes(input[i][1]));
  }
});

test('only explicitly named CVEs with matching component references reach each inventory item', () => {
  const document = {bomFormat:'CycloneDX', specVersion:'1.6',
    components:[{type:'library', name:'alpha', 'bom-ref':'first', components:[
      {type:'library', name:'beta', 'bom-ref':'second'}]}, {type:'library',name:'gamma'}],
    vulnerabilities:[
      {id:'CVE-2022-1004',affects:[{ref:'second'},{ref:'second'}]},
      {id:'CVE-2022-1005'},
      {id:'CVE-2022-1006',affects:[{ref:'missing'}]},
      {id:'not-a-cve',affects:[{ref:'first'}]},
      {id:'CVE-2022-1010',affects:[{ref:'first'},{ref:'second'}]}
    ]};
  assert.deepEqual(parseSoftwareInventory(document).components.map(c=>c.advisory_ids),
    [['CVE-2022-1010'],['CVE-2022-1004','CVE-2022-1010'],[]]);
  document.components.push({type:'device','bom-ref':'second'});
  assert.throws(()=>parseSoftwareInventory(document),/DUPLICATE_INVENTORY_REFERENCE/);
  assert.deepEqual(parseSoftwareInventory({software:['alpha']}).components[0].advisory_ids,[]);
});

test('identical components retain distinct source locations and original bom-ref strings', () => {
  const library = {type:'library', name:'shared', version:'1.0.0'};
  const first = ' branch/~A ', second = '第二份';
  const document = {bomFormat:'CycloneDX', specVersion:'1.6',
    metadata:{component:{type:'application', name:'App', components:[{...library, 'bom-ref':first}]}},
    components:[{type:'device'}, {type:'device', components:[{type:'device', components:[{...library, 'bom-ref':second}]}]}, library],
    vulnerabilities:[
      {id:'CVE-2099-12345', affects:[{ref:first}, {ref:second}]},
      {id:'CVE-2099-12346', affects:[{ref:second}]}
    ]};
  const inventory = parseSoftwareInventory(document);
  assert.equal(Object.hasOwn(inventory, 'input_sha256'), false);
  const paths = ['/metadata/component', '/metadata/component/components/0',
    '/components/1/components/0/components/0', '/components/2'];
  assert.deepEqual(inventory.components.map(c => c.input_pointer), paths);
  for (const item of inventory.components) {
    const source = item.input_pointer.slice(1).split('/').reduce((node, key) => node[key], document);
    assert.equal(item.name, source.name);
    assert.equal(Object.hasOwn(item, 'bom_ref'), Object.hasOwn(source, 'bom-ref'));
    assert.equal(item.bom_ref, source['bom-ref']);
  }
  assert.deepEqual(inventory.components.map(c => c.advisory_ids),
    [[], ['CVE-2099-12345'], ['CVE-2099-12345', 'CVE-2099-12346'], []]);
});

test('bounded parser rejects unknown formats, excessive nesting, oversized lists and declared discovery inputs', () => {
  assert.throws(()=>parseSoftwareInventory({session:['a']}),/INVALID_INVENTORY/);
  assert.throws(()=>parseSoftwareInventory({software:[],host:'example.invalid'}),/INVALID_INVENTORY/);
  assert.throws(()=>parseSoftwareInventory({bomFormat:'CycloneDX',specVersion:'1.4'}),/UNSUPPORTED_INVENTORY_VERSION/);
  assert.throws(()=>parseSoftwareInventory({software:Array(201).fill('lib')}),/INVENTORY_COMPONENT_LIMIT/);
  const doc = {bomFormat:'CycloneDX',specVersion:'1.6',components:[]};
  let children = doc.components;
  for (let i = 0; i < 17; i++) {
    const entry = {type:'device',components:[]};
    children.push(entry); children = entry.components;
  }
  assert.throws(()=>parseSoftwareInventory(doc), /INVENTORY_DEPTH_LIMIT/);
  assert.throws(()=>parseSoftwareInventory({...doc,metadata:{lifecycles:[{phase:'discovery'}]}}),/INVALID_INVENTORY/);
});

test('local UTF-8 JSON reader supports a BOM and rejects URLs, UNC paths, invalid UTF-8, directories and oversized files', async t => {
  for (const file of ['https://example.invalid/bom.json','file:///tmp/bom','//host/bom',String.raw`\\host\share\bom`]) {
    await assert.rejects(readSoftwareInventory(file), /LOCAL_INVENTORY_FILE_REQUIRED/);
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'memz-inventory-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,'inventory.json');
  const plain = Buffer.from('{"software":["lib 2.0"]}\n', 'utf8');
  const withBom = Buffer.concat([Buffer.from([0xef,0xbb,0xbf]), plain]);
  await fs.writeFile(file, withBom);
  const first = await readSoftwareInventory(file);
  assert.equal(first.components[0].name, 'lib');
  assert.equal(first.input_sha256, createHash('sha256').update(withBom).digest('hex'));
  await fs.writeFile(file, plain);
  const second = await readSoftwareInventory(file);
  assert.equal(second.input_sha256, createHash('sha256').update(plain).digest('hex'));
  assert.notEqual(first.input_sha256, second.input_sha256);
  assert.deepEqual(first.components, second.components);
  await fs.writeFile(file, Buffer.from([0xc3,0x28]));
  await assert.rejects(readSoftwareInventory(file), /INVALID_INVENTORY_JSON/);
  await assert.rejects(readSoftwareInventory(dir), /LOCAL_INVENTORY_FILE_REQUIRED|EISDIR/);
  await fs.truncate(file, 2*1024*1024+1);
  await assert.rejects(readSoftwareInventory(file), /INVENTORY_FILE_TOO_LARGE/);
});
