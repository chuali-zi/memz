'use strict';
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const {createHash} = require('node:crypto');
const {CVE_ID} = require('./normalize');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_COMPONENTS = 200;
const MAX_DEPTH = 16;
const softwareTypes = new Set(['application', 'framework', 'library', 'container', 'platform',
  'operating-system', 'firmware', 'device-driver']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => { throw new Error(code); };

function field(value) {
  if (typeof value !== 'string' || value.length > 300 || !value.isWellFormed() ||
      /[\u0000-\u001f\u007f]/.test(value)) return null;
  return value.trim() || null;
}

function packageName(value) {
  const name = field(value);
  if (!name || /:\/\/|^[\\/]|^\d+(?:\.\d+){3}(?:$|:)|^HTTP\/|^(?:server|host|user-agent):/i.test(name)) return null;
  return /^[\p{L}\p{N}@][\p{L}\p{M}\p{N} @./_+():#-]*$/u.test(name) ? name : null;
}

function component(name, version, vendor, ecosystem, gaps = []) {
  const requiresIdentityReview = !name || gaps.length > 0;
  for (const [key, value] of Object.entries({name, version, vendor, ecosystem})) {
    if (!value) gaps.push('missing_' + key);
  }
  return {name, version, vendor, ecosystem, gaps, requires_identity_review:requiresIdentityReview, advisory_ids:[]};
}

function listedSoftware(entry) {
  if (typeof entry === 'string') {
    const line = field(entry);
    // An unadorned number can also be part of a name, e.g. "Windows Server 2022".
    // The object form represents such versions without ambiguity.
    const parts = line?.match(/^(.+?) +((?:v\d+|\d+\.\d+)[\w.+~-]*)$/i);
    const name = packageName(parts?.[1] || line);
    if (!name || /(?:\/\d|\w:\d)/.test(name)) return component(null, null, null, null, ['unrecognized_entry']);
    return component(name, parts?.[2] || null, null, null);
  }
  if (!object(entry) || Object.keys(entry).some(key => !['name','version','vendor','ecosystem'].includes(key))) {
    return component(null, null, null, null, ['unrecognized_entry']);
  }
  return component(packageName(entry.name), field(entry.version), field(entry.vendor), field(entry.ecosystem)?.toLowerCase() || null);
}

function cycloneComponent(entry) {
  let name = packageName(entry.name), version = field(entry.version), ecosystem = null;
  const gaps = [];
  if (entry.purl !== undefined) {
    // Preserve package coordinates where the ecosystem uses a namespace.
    // A qualifier can identify a distro or architecture with distinct fixes.
    const match = field(entry.purl)?.match(/^pkg:([a-z][a-z0-9.+-]*)\/([^?#@]+)(?:@([^?#@]+))?([?#].*)?$/i);
    try {
      if (!match) throw new Error('invalid');
      const type = match[1].toLowerCase();
      const segments = match[2].split('/').map(decodeURIComponent);
      if (segments.some(part => !part || /[\x00-\x1f/\\]/.test(part))) throw new Error('invalid');
      const leaf = segments.at(-1);
      const qualified = segments.join(type === 'maven' ? ':' : '/');
      const group = field(entry.group);
      if ((name && name !== leaf && name !== qualified) || (group && group !== segments.slice(0,-1).join('/'))) {
        gaps.push('purl_identity_conflict');
      } else if (name && ['npm','maven','golang'].includes(type)) {
        name = packageName(qualified);
      } else if (segments.length > 1 && name !== qualified) {
        gaps.push('unassessed_namespace');
      }
      const purlVersion = match[3] && field(decodeURIComponent(match[3]));
      if (match[3] && !purlVersion) throw new Error('invalid');
      if (version && purlVersion && version !== purlVersion) gaps.push('purl_version_conflict');
      if (!version) version = purlVersion || null;
      if (match[4]) gaps.push('purl_qualifiers_unassessed');
      ecosystem = type === 'generic' ? null : type;
    } catch { gaps.push('invalid_purl'); }
  } else if (field(entry.group)) gaps.push('unassessed_namespace');
  if (gaps.length) version = null;
  return component(name, version, field(entry.manufacturer?.name), ecosystem, gaps);
}

function parseSoftwareInventory(document) {
  if (!object(document)) fail('INVALID_INVENTORY');
  if (Array.isArray(document.software) && Object.keys(document).length === 1) {
    if (document.software.length > MAX_COMPONENTS) fail('INVENTORY_COMPONENT_LIMIT');
    const components = document.software.map((entry, index) => ({
      ...listedSoftware(entry), input_pointer:'/software/' + index
    }));
    return {format:'software', spec_version:null, components};
  }
  if (document.bomFormat !== 'CycloneDX') fail('INVALID_INVENTORY');
  if (!['1.5','1.6'].includes(document.specVersion)) fail('UNSUPPORTED_INVENTORY_VERSION');
  const lifecycles = document.metadata?.lifecycles;
  if (lifecycles !== undefined && (!Array.isArray(lifecycles) || lifecycles.some(item => item?.phase === 'discovery'))) fail('INVALID_INVENTORY');
  const components = [];
  const references = new Map();
  let visited = 0;
  function visitList(entries, pointer, depth) {
    if (!Array.isArray(entries)) fail('INVALID_INVENTORY');
    for (const [index, entry] of entries.entries()) visit(entry, pointer + '/' + index, depth);
  }
  function visit(entry, pointer, depth) {
    if (depth > MAX_DEPTH) fail('INVENTORY_DEPTH_LIMIT');
    if (++visited > MAX_COMPONENTS) fail('INVENTORY_COMPONENT_LIMIT');
    if (!object(entry)) fail('INVALID_INVENTORY');
    const software = softwareTypes.has(entry.type) ? cycloneComponent(entry) : null;
    if (software) {
      software.input_pointer = pointer;
      components.push(software);
    }
    const ref = entry['bom-ref'];
    if (ref !== undefined) {
      if (typeof ref !== 'string' || !ref.length) fail('INVALID_INVENTORY');
      if (references.has(ref)) fail('DUPLICATE_INVENTORY_REFERENCE');
      references.set(ref, software);
      if (software) software.bom_ref = ref;
    }
    if (entry.components !== undefined) visitList(entry.components, pointer + '/components', depth + 1);
  }
  if (document.metadata?.component !== undefined) visit(document.metadata.component, '/metadata/component', 1);
  visitList(document.components ?? [], '/components', 1);
  if (document.vulnerabilities !== undefined) {
    if (!Array.isArray(document.vulnerabilities)) fail('INVALID_INVENTORY');
    const advisorySets = new Map();
    for (const advisory of document.vulnerabilities) {
      const id = field(advisory?.id)?.toUpperCase();
      if (!id || !CVE_ID.test(id) || advisory.affects === undefined) continue;
      if (!Array.isArray(advisory.affects)) fail('INVALID_INVENTORY');
      for (const affected of advisory.affects) {
        const item = references.get(affected?.ref);
        if (!item) continue;
        if (!advisorySets.has(item)) advisorySets.set(item, new Set());
        advisorySets.get(item).add(id);
      }
    }
    for (const [item, ids] of advisorySets) item.advisory_ids = [...ids];
  }
  return {format:'cyclonedx', spec_version:document.specVersion, components};
}

async function readSoftwareInventory(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || /[\x00-\x1f]/.test(filePath) ||
      /^(?:[\\/]{2}|[a-z][a-z0-9+.-]*:)/i.test(filePath) && !/^[a-z]:[\\/]/i.test(filePath)) fail('LOCAL_INVENTORY_FILE_REQUIRED');
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail('LOCAL_INVENTORY_FILE_REQUIRED');
    if (stat.size > MAX_BYTES) fail('INVENTORY_FILE_TOO_LARGE');
    const bytes = Buffer.allocUnsafe(MAX_BYTES + 1);
    let used = 0;
    while (used < bytes.length) {
      const {bytesRead} = await handle.read(bytes, used, bytes.length-used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > MAX_BYTES) fail('INVENTORY_FILE_TOO_LARGE');
    const payload = bytes.subarray(0, used);
    let document;
    try { document = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(payload)); }
    catch { fail('INVALID_INVENTORY_JSON'); }
    return {...parseSoftwareInventory(document), input_sha256:createHash('sha256').update(payload).digest('hex')};
  } finally { await handle.close(); }
}

module.exports = {parseSoftwareInventory, readSoftwareInventory};
