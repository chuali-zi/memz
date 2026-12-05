'use strict';

// Read a fixed CVE5 observation for a software inventory review. Only the
// publisher's structured version statement is evaluated.
const STATES = new Set(['affected', 'unaffected', 'unknown']);
const NUMBER_TRIPLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const REGISTRIES = new Map([
  ['https://www.npmjs.com', 'npm'], ['https://registry.npmjs.org', 'npm'],
  ['https://pypi.org', 'pypi'], ['https://crates.io', 'cargo'],
  ['https://rubygems.org', 'gem'], ['https://packagist.org', 'composer']
]);
const DISTROS = new Set(['deb', 'debian', 'ubuntu', 'rpm', 'redhat', 'rhel', 'apk', 'alpine', 'alpm']);
// Recognized distribution labels require packaging evidence. They are not
// aliases for matching the vendor identity in a publisher statement.
const DISTRO_VENDORS = new Set(['debian', 'debian project', 'ubuntu', 'canonical', 'suse', 'alpine linux',
  'red hat', 'red hat inc', 'red hat inc.', 'red hat, inc', 'red hat, inc.', 'fedora', 'fedora project']);
const list = value => Array.isArray(value) ? value : [];
const nameKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const unspecified = value => ['', 'n/a', 'na', 'unknown', 'unspecified', '*'].includes(nameKey(value));
const result = (status, reason) => ({status, reason});
const unknown = reason => result('unknown', reason);
// Excerpts remain JSON scalars even for malformed imported records. The JSON
// pointer always addresses the complete value in the immutable observation.
const excerpt = value => typeof value === 'string' ? value.slice(0, 300) : undefined;

// The upstream naming guide identifies nginx and NGINX Open Source as names
// for the same project: https://blog.nginx.org/about/the-nginx-name
function inventoryProductNames(name) {
  const key = nameKey(name);
  return key === 'nginx' ? [key, 'nginx open source'] : [key];
}

function vendorKey(vendor, product) {
  const key = nameKey(vendor);
  if (!['nginx', 'nginx open source'].includes(nameKey(product))) return key;
  if (/^f5(?: networks)?(?:,? inc\.?)?$/.test(key)) return 'f5';
  if (/^nginx(?:,? inc\.?)?$/.test(key)) return 'nginx';
  return key;
}

function identityMatch(name, item) {
  const [exact, upstream] = inventoryProductNames(name);
  const product = nameKey(item.product);
  if (product === exact) return 'product';
  if (upstream && product === upstream) {
    return ['f5', 'nginx'].includes(vendorKey(item.vendor, item.product)) ? 'nginx_upstream_name' : null;
  }
  return name === item.packageName ? 'package' : null;
}

function literalVersion(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9+._:-]{0,255}$/.test(value) &&
    !/(^|\.)x($|\.)/i.test(value) && !unspecified(value);
}

function numbers(version) {
  return typeof version === 'string' && version.length <= 256 && version.trim() === version && NUMBER_TRIPLE.test(version)
    ? version.split('.').map(BigInt) : null;
}

function compare(left, right) {
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

// 'miss' means the entry was interpreted and the version falls outside it.
// An uninterpretable entry must never lead to an unaffected defaultStatus.
function versionEntry(entry, installed, customNginx) {
  if (!entry || !STATES.has(entry.status)) return unknown('unsupported_version_entry');
  if (Object.hasOwn(entry, 'changes')) return unknown('version_changes_require_review');
  const exclusive = Object.hasOwn(entry, 'lessThan');
  const inclusive = Object.hasOwn(entry, 'lessThanOrEqual');
  if (!exclusive && !inclusive) {
    if (!literalVersion(entry.version)) return unknown('unsupported_version_entry');
    if (entry.version === installed) return result(entry.status, 'exact_version');
    // Noncanonical labels can express aliases or prose. Do not draw a negative
    // conclusion from mismatching opaque labels under an unknown version scheme.
    return numbers(entry.version) && numbers(installed) ? result('miss', 'outside_entry') : unknown('unsupported_version_entry');
  }
  if (exclusive && inclusive) return unknown('unsupported_version_entry');
  if (entry.versionType !== 'semver' && !(entry.versionType === 'custom' && customNginx)) {
    return unknown('unsupported_version_type');
  }
  const installedParts = numbers(installed);
  // CVE5 permits the conventional zero start for the earliest possible version.
  const start = entry.version === '0' ? [0n, 0n, 0n] : numbers(entry.version);
  const end = numbers(exclusive ? entry.lessThan : entry.lessThanOrEqual);
  if (!installedParts || !start || !end || compare(start, end) > 0 || (exclusive && compare(start, end) === 0)) {
    return unknown('unsupported_version_entry');
  }
  const upperComparison = compare(installedParts, end);
  if (compare(start, installedParts) > 0 || upperComparison > 0 || (exclusive && upperComparison === 0)) {
    return result('miss', 'outside_entry');
  }
  return result(entry.status, 'declared_range');
}

function summarize(findings) {
  const definite = new Set(findings.map(finding => finding.status).filter(status => status !== 'unknown'));
  if (definite.size > 1) return unknown('conflicting_statements');
  return findings.find(finding => finding.status === 'unknown') || findings[0];
}

function registryKey(url) {
  if (typeof url !== 'string') return '';
  return REGISTRIES.get(url.replace(/\/$/, '')) || '';
}

function productAssessment(component, item, scope, pointer, containerPath, identity) {
  const ecosystem = nameKey(component.ecosystem);
  const vendor = vendorKey(item.vendor, item.product);
  const customNginx = ['nginx', 'nginx open source'].includes(nameKey(item.product)) && ['nginx', 'f5'].includes(vendor);
  const entries = list(item.versions);
  const matches = entries.map(entry => versionEntry(entry, component.version, customNginx));
  const relevant = matches.filter(finding => finding.status !== 'miss');
  let finding = relevant.length ? summarize(relevant) : result(
    STATES.has(item.defaultStatus) ? item.defaultStatus : 'unknown',
    STATES.has(item.defaultStatus) ? 'declared_default' : 'no_declared_default'
  );
  if (item.versions !== undefined && !Array.isArray(item.versions)) finding = unknown('unsupported_version_entry');
  if (unspecified(component.version) || ['latest', 'any', 'stable', 'all'].includes(nameKey(component.version))) {
    finding = unknown('version_required');
  } else if (!literalVersion(component.version)) {
    finding = unknown('unsupported_inventory_version');
  }
  const versionRelation = finding;
  const conditions = [];
  for (const field of ['modules', 'platforms', 'programFiles', 'programRoutines', 'cpes']) {
    if (list(item[field]).length) conditions.push(pointer + '/' + field);
  }
  for (const field of ['configurations', 'cpeApplicability']) {
    if (list(scope[field]).length) conditions.push(containerPath + '/' + field);
  }
  const reviewReasons = [];
  if (DISTROS.has(ecosystem) || DISTRO_VENDORS.has(vendor) || DISTRO_VENDORS.has(nameKey(component.vendor)) ||
      /^\d+:|[-+~](?:\d|r\d|deb\d|dfsg)|ubuntu|debian|\.el\d/i.test(component.version)) {
    reviewReasons.push('distribution_review_required');
  }
  if (conditions.length) reviewReasons.push('configuration_requires_review');
  if (ecosystem && (ecosystem !== registryKey(item.collectionURL) || component.name !== item.packageName)) {
    reviewReasons.push('ecosystem_unverified');
  } else if (!ecosystem && identity === 'package') {
    reviewReasons.push('ecosystem_required');
  }
  if (!component.vendor && !ecosystem) reviewReasons.push('vendor_required');
  if (component.vendor && (unspecified(item.vendor) || vendorKey(component.vendor, item.product) !== vendor)) reviewReasons.push('vendor_unverified');
  if (finding.status === 'unknown') reviewReasons.push(finding.reason);
  if (reviewReasons.length) finding = unknown(reviewReasons[0]);
  const versions = [];
  // Always evaluate every entry. Show the matched or unresolved statements
  // first, retaining the fixed pointer to the complete declaration.
  const indices = entries.map((_, index) => index);
  const selected = indices.filter(index => matches[index].status !== 'miss').concat(indices.filter(index => matches[index].status === 'miss'));
  for (const index of selected.slice(0, 8)) {
    const entry = entries[index] || {};
    versions.push({pointer: pointer + '/versions/' + index, version: excerpt(entry.version), status: excerpt(entry.status),
      versionType: excerpt(entry.versionType), lessThan: excerpt(entry.lessThan), lessThanOrEqual: excerpt(entry.lessThanOrEqual)});
  }
  return {...finding, review_reasons: reviewReasons, version_relation: versionRelation.status, version_reason: versionRelation.reason,
    container: containerPath, pointer, identity_match: identity, vendor: excerpt(item.vendor), product: excerpt(item.product), packageName: excerpt(item.packageName),
    collectionURL: excerpt(item.collectionURL), defaultStatus: excerpt(item.defaultStatus), conditions, versions, version_count: entries.length};
}

function repairReferences(container, path, scope) {
  const references = [];
  for (const [index, ref] of list(container.references).entries()) {
    const tags = [...new Set(list(ref?.tags).filter(tag => tag === 'patch' || tag === 'vendor-advisory'))];
    if (!tags.length || typeof ref.url !== 'string' || ref.url.length > 2048) continue;
    let url;
    try { url = new URL(ref.url); } catch { continue; }
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      references.push({url: ref.url, tags, scope, container: path, pointer: path + '/references/' + index});
    }
  }
  return references;
}

function assessPatchEvidence(component, raw) {
  const empty = reason => ({...unknown(reason), evidence: [], references: []});
  if (!component || unspecified(component.name)) {
    return empty('component_identity_incomplete');
  }
  if (raw?.dataType !== 'CVE_RECORD' || !/^5\./.test(raw.dataVersion) || raw.cveMetadata?.state !== 'PUBLISHED') {
    return empty('not_published_cve5');
  }
  const containers = [['/containers/cna', raw.containers?.cna],
    ...list(raw.containers?.adp).map((container, index) => ['/containers/adp/' + index, container])];
  const evidence = [], differentVendor = [], vendors = new Set();
  for (const [path, container] of containers) {
    if (!container) continue;
    for (const [index, item] of list(container.affected).entries()) {
      const identity = item && identityMatch(component.name, item);
      if (!identity) continue;
      const statement = productAssessment(component, item, container, path + '/affected/' + index, path, identity);
      // Decide identity from the full publisher fields. The statement holds
      // only bounded display excerpts, which can share a prefix across vendors.
      const vendor = vendorKey(item.vendor, item.product);
      if (component.vendor && !unspecified(item.vendor) && vendor !== vendorKey(component.vendor, item.product)) {
        differentVendor.push(statement);
      } else {
        evidence.push(statement);
        vendors.add(vendor);
      }
    }
  }
  if (!evidence.length && differentVendor.length) return {...unknown('vendor_mismatch'), evidence: differentVendor, references: []};
  if (!evidence.length) return empty('no_matching_product');
  // CVE5 tags belong to a reference in a container. A container can describe
  // several products, so no link here proves a component-specific fix.
  const retainedContainers = new Set(evidence.map(statement => statement.container));
  const matchedReferences = containers.filter(([path]) => retainedContainers.has(path))
    .flatMap(([path, container]) => repairReferences(container, path, 'matched_container'));
  const generalReferences = containers.filter(([, container]) => container &&
    (container.affected === undefined || (Array.isArray(container.affected) && container.affected.length === 0)))
    .flatMap(([path, container]) => repairReferences(container, path, 'record_wide'));
  const references = matchedReferences.concat(generalReferences);
  let {status, reason} = summarize(evidence);
  if (!component.vendor && vendors.size > 1) ({status, reason} = unknown('ambiguous_vendor'));
  // ADPs may publish record-wide conditions without repeating the CNA product.
  const recordConditions = [];
  for (const [path, container] of containers) {
    if (!container || list(container.affected).length) continue;
    for (const field of ['configurations', 'cpeApplicability']) {
      if (list(container[field]).length) recordConditions.push(path + '/' + field);
    }
  }
  if (recordConditions.length) return {...unknown('configuration_requires_review'), evidence, references, conditions: recordConditions};
  return {status, reason, evidence, references};
}

module.exports = {assessPatchEvidence, inventoryProductNames};
