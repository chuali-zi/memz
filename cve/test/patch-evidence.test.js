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
