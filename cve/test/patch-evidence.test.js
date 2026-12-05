'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/cve5.json');
const {assessPatchEvidence, inventoryProductNames} = require('../patch-evidence');

const inventory = {name: 'ExampleWidget', version: '1.1.0', vendor: 'ExampleVendor'};
function assess(change, component = inventory) {
  const raw = structuredClone(fixture);
  const item = raw.containers.cna.affected[0];
  change?.(item, raw);
  return assessPatchEvidence(component, raw);
}

test('published numeric range includes the lower bound and respects either upper boundary', () => {
  for (const [version, status] of [['0.9.9', 'unaffected'], ['1.0.0', 'affected'], ['1.1.9', 'affected'], ['1.2.0', 'unaffected']]) {
    const result = assess(null, {...inventory, version});
    assert.equal(result.status, status);
    assert.equal(result.evidence[0].versions[0].lessThan, '1.2.0');
    assert.equal(result.evidence[0].versions[0].pointer, '/containers/cna/affected/0/versions/0');
    assert.equal(result.references.find(item => item.tags.includes('patch')).container, '/containers/adp/0');
    assert.ok(!JSON.stringify(result).includes('fixed_version'));
  }
  const change = item => {item.versions = [{version: '0', lessThanOrEqual: '1.10.0', versionType: 'semver', status: 'affected'}];};
  assert.equal(assess(change, {...inventory, version: '1.10.0'}).status, 'affected');
  assert.equal(assess(change, {...inventory, version: '1.9.9'}).status, 'affected');
  assert.equal(assess(change, {...inventory, version: '1.10.1'}).status, 'unaffected');
});

test('unresolved identity, registry or installed version keeps the advisory and its source evidence', () => {
  const vendorless = assess(null, {name: inventory.name, version: inventory.version});
  assert.equal(vendorless.reason, 'vendor_required');
  assert.equal(vendorless.evidence[0].version_relation, 'affected');
  assert.equal(assess(null, {...inventory, vendor: 'Elsewhere'}).reason, 'vendor_mismatch');
  assert.equal(assess(null, {...inventory, name: 'ExampleWid'}).reason, 'no_matching_product');
  assert.equal(assess(null, {...inventory, version: null}).reason, 'version_required');
  assert.equal(assess(null, {...inventory, ecosystem: 'unmapped'}).reason, 'ecosystem_unverified');
  const registry = item => Object.assign(item, {packageName: 'example-widget', collectionURL: 'https://registry.npmjs.org/'});
  const pkg = {name: 'example-widget', version: '1.1.0', ecosystem: 'npm'};
  assert.equal(assess(registry, pkg).status, 'affected');
  assert.equal(assess(registry, {...pkg, ecosystem: 'pypi'}).status, 'unknown');
  assert.equal(assess(registry, {...pkg, ecosystem: undefined, vendor: inventory.vendor}).status, 'unknown');
  assert.equal(assess(item => registry(Object.assign(item, {product: 'other'})), {...pkg, name: 'Example-Widget'}).status, 'unknown');
});

test('source conflicts, changes, platform or packaging conditions override a definite range', () => {
  const adp = (item, raw) => {raw.containers.adp[0].affected = [{...item, versions: [{version: '1.1.0', status: 'unaffected'}]}];};
  assert.equal(assess(adp).reason, 'conflicting_statements');
  assert.equal(assess(item => {item.versions.push({version: '1.1.0', status: 'unaffected'});}).reason, 'conflicting_statements');
  assert.equal(assess(item => {item.versions[0].changes = [{at: '1.1.0', status: 'unaffected'}];}).reason, 'version_changes_require_review');
  assert.equal(assess(item => {item.platforms = ['test platform'];}).reason, 'configuration_requires_review');
  assert.equal(assess((item, raw) => {raw.containers.adp[0].configurations = [{lang: 'en', value: 'fixture'}];}).reason, 'configuration_requires_review');
  for (const version of ['1.1.0-1ubuntu2', '1:1.1.0-1', '1.1.0-r1']) {
    assert.equal(assess(null, {...inventory, version}).reason, 'distribution_review_required');
  }
  assert.equal(assess(null, {...inventory, ecosystem: 'deb'}).reason, 'distribution_review_required');
  const combined = assess(item => {item.modules = ['optional'];}, {...inventory, vendor: null, ecosystem: 'deb'});
  assert.deepEqual(combined.evidence[0].review_reasons, ['distribution_review_required', 'configuration_requires_review', 'ecosystem_unverified']);
  assert.equal(combined.evidence[0].version_relation, 'affected');
});

test('a supplied vendor rules out other named vendors while unnamed claims remain ambiguous', () => {
  const add = vendor => (item, raw) => {raw.containers.adp[0].affected = [{...item, vendor, versions: [{version: '1.1.0', status: 'unaffected'}]}];};
  assert.equal(assess(add('another vendor')).evidence.length, 1);
  assert.equal(assess(add('another vendor'), {...inventory, vendor: null}).reason, 'ambiguous_vendor');
  assert.equal(assess(add('n/a')).status, 'unknown');
});

test('publisher vendor identity and ambiguity use full values even when the displayed prefixes coincide', () => {
  const prefix = 'a'.repeat(300);
  const change = (item, raw) => {
    item.vendor = prefix + '-other';
    raw.containers.adp[0].affected = [{...item, vendor:prefix + '-second'}];
  };
  const mismatch = assess(change, {...inventory, vendor:prefix});
  assert.equal(mismatch.reason, 'vendor_mismatch');
  assert.deepEqual(mismatch.references, []);
  assert.deepEqual(mismatch.evidence.map(statement=>statement.vendor), [prefix,prefix]);
  const ambiguous = assess(change, {...inventory, vendor:null});
  assert.equal(ambiguous.reason, 'ambiguous_vendor');
  const match = assess(change, {...inventory, vendor:prefix + '-second'});
  assert.equal(match.status, 'affected');
  assert.deepEqual(match.evidence.map(statement=>statement.container), ['/containers/adp/0']);
});

test('distribution vendor labels on either side require package evidence without changing vendor identity', () => {
  const component = {...inventory, version:'2.0.0'}; // Outside the source range; defaultStatus is unaffected.
  const byVendor = vendor => item => { item.vendor = vendor; };
  for (const vendor of ['Red Hat','Red Hat, Inc','Red Hat, Inc.','Red Hat Inc.','Red Hat Inc','Fedora Project','Fedora']) {
    const finding = assess(byVendor(vendor), {...component, vendor});
    assert.equal(finding.status, 'unknown');
    assert.equal(finding.reason, 'distribution_review_required');
    assert.equal(finding.evidence[0].version_relation, 'unaffected');
  }
  assert.equal(assess(byVendor('n/a'), {...component,vendor:'Red Hat, Inc'}).reason, 'distribution_review_required');
  assert.equal(assess(byVendor('Fedora Project'), {...component,vendor:null}).reason, 'distribution_review_required');
  assert.equal(assess(byVendor('Fedora Project'), {...component,vendor:'Fedora'}).reason, 'vendor_mismatch');
  assert.equal(assess(byVendor('Different vendor'), {...component,vendor:'Red Hat'}).reason, 'vendor_mismatch');
  assert.equal(assess(byVendor('Fedora Project Tools'), {...component,vendor:'Fedora Project Tools'}).status, 'unaffected');
});

test('repair links follow the retained source containers and keep their original reference pointers', () => {
  const raw = structuredClone(fixture);
  const product = raw.containers.cna.affected[0];
  const otherProduct = {...product, product:'Other package'};
  const patch = label => ({url:'https://example.invalid/' + label, tags:['patch']});
  raw.containers.cna = {affected:[{...product, vendor:'Other vendor'}], references:[patch('a'),patch('b'),patch('c')]};
  raw.containers.adp = [
    {affected:[otherProduct], references:[patch('different-product')]},
    {affected:[otherProduct,product], references:[{url:'invalid',tags:['patch']},patch('matched')]},
    {references:[patch('general')]},
    {affected:{product:'malformed'}, references:[patch('malformed-scope')]},
    {affected:[], references:[patch('general-empty')]}
  ];
  const result = assessPatchEvidence(inventory, raw);
  assert.equal(result.status, 'affected');
  assert.deepEqual(result.evidence.map(s=>s.pointer), ['/containers/adp/1/affected/1']);
  assert.deepEqual(result.references.map(r=>[r.url, r.scope, r.container, r.pointer]), [
    [patch('matched').url,'matched_container','/containers/adp/1','/containers/adp/1/references/1'],
    [patch('general').url,'record_wide','/containers/adp/2','/containers/adp/2/references/0'],
    [patch('general-empty').url,'record_wide','/containers/adp/4','/containers/adp/4/references/0']
  ]);
  const mismatch = assessPatchEvidence({...inventory, vendor:'Third vendor'}, raw);
  assert.equal(mismatch.reason, 'vendor_mismatch');
  assert.deepEqual(mismatch.references, []);
  assert.deepEqual(assessPatchEvidence({...inventory, name:'Missing package'}, raw).references, []);
});

test('record-wide CNA links cannot displace a matching ADP from the bounded report preview', () => {
  const result = assess((item, raw) => {
    raw.containers.adp[0].affected = [item];
    delete raw.containers.cna.affected;
    raw.containers.cna.references = Array.from({length:4}, (_, i)=>({
      url:'https://example.invalid/general/' + i, tags:['vendor-advisory']
    }));
  });
  assert.equal(result.references.length, 5);
  assert.deepEqual(result.references.slice(0,3).map(r=>r.scope), ['matched_container','record_wide','record_wide']);
  assert.equal(result.references[0].container, '/containers/adp/0');
});

test('unknown version semantics cannot fall through to an unaffected default', () => {
  for (const overrides of [{versionType: 'custom'}, {versionType: 'git'}, {version: 'one'},
    {lessThan: '1.x'}, {lessThan: '1.2'}, {lessThan: '*'}, {lessThan: '0.1.0'},
    {lessThanOrEqual: '1.2.0'}, {version: '01.0.0'}]) {
    assert.equal(assess(item => Object.assign(item.versions[0], overrides)).status, 'unknown');
  }
  assert.equal(assess(item => {delete item.defaultStatus;}, {...inventory, version: '2.0.0'}).reason, 'no_declared_default');
  assert.equal(assess(item => {item.versions = [{version: '1.1.0', status: 'affected'}];}).reason, 'exact_version');
  assert.equal(assess(item => {item.versions = [{version: '1.x', status: 'affected'}];}).status, 'unknown');
  assert.equal(assess(null, {...inventory, version: '1.1.0-rc.2'}).status, 'unknown');
  assert.equal(assess((item, raw) => {raw.cveMetadata.state = 'REJECTED';}).reason, 'not_published_cve5');
});

test('numeric custom nginx ranges need the exact upstream product and an acknowledged vendor', () => {
  const nginx = (vendor, product) => item => {
    Object.assign(item, {vendor, product});
    item.versions[0].versionType = 'custom';
  };
  const component = {name: 'nginx', vendor: 'F5', version: '1.1.0'};
  assert.equal(assess(nginx('F5', 'nginx'), component).status, 'affected');
  const official = nginx('F5 Networks, Inc.', 'NGINX Open Source');
  assert.equal(assess(official, component).status, 'affected');
  assert.equal(assess(official, component).evidence[0].identity_match, 'nginx_upstream_name');
  const incomplete = assess(official, {...component, vendor: null});
  assert.equal(incomplete.reason, 'vendor_required');
  assert.equal(incomplete.evidence[0].version_relation, 'affected');
  for (const label of ['NGINX Plus', 'NGINX Ingress Controller', 'nginxx']) {
    assert.equal(assess(nginx('F5', label), component).reason, 'no_matching_product');
  }
  assert.equal(assess(nginx('unrelated', 'nginx open source'), component).reason, 'no_matching_product');
  assert.equal(assess(nginx('F5', 'nginx'), {...component, name: 'nginx open source'}).reason, 'no_matching_product');
  assert.deepEqual(inventoryProductNames('NGINX'), ['nginx', 'nginx open source']);
  assert.deepEqual(inventoryProductNames('nginx plus'), ['nginx plus']);
  assert.equal(assess(nginx('unrelated', 'nginx'), {...component, vendor: 'unrelated'}).reason, 'unsupported_version_type');
});

test('preview limit never hides conflicts in later source entries from the evaluation', () => {
  const result = assess(item => {
    item.versions = Array.from({length: 9}, () => ({version: '1.1.0', status: 'affected'}));
    item.versions.push({version: '1.1.0', status: 'unaffected'});
  });
  assert.equal(result.reason, 'conflicting_statements');
  assert.equal(result.evidence[0].version_count, 10);
  assert.equal(result.evidence[0].versions.length, 8);
});
