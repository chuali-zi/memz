'use strict';

const names = ['name', 'software', 'product', 'component', 'package', 'pkg', 'app', '软件', '软件名', '产品', '组件', '包名'];
const current = ['version', 'installedVersion', 'current', 'ver', 'v', '当前', '当前版本', '装机版', '版本'];
const descriptions = ['query', 'q', 'description', 'symptom', 'issue', '描述', '问题', '现象'];
const versionOnly = /^v?\d[\w.+:~-]*$/i;
const packageLine = /^([\p{L}@][\p{L}\p{N}@./_+ -]*?)\s+(v?\d+(?:\.\d+|\.x)[\w.+:~-]*)$/iu;
const normalized = value => value.trim().toLowerCase();
const pointerKey = key => key.replace(/~/g, '~0').replace(/\//g, '~1');
const invalid = () => { throw Object.assign(new Error('INVALID_QUERY'), {status: 400}); };
const hints = {
  software_name_needed:'请补充这条版本记录对应的软件名。',
  component_not_registered:'请核对软件在本机维护清单中的名称。',
  inventory_version_disagrees:'输入版本与登记版本不一致，请核对当前安装版本。',
  several_inventory_entries:'多个登记项符合，请补充厂商、包生态或版本。',
  conflicting_fields:'同一项有互相冲突的字段，请标明当前软件名和版本。',
  incomplete_fields:'这段记录没有可读的完整字段，请补全软件名或公告描述。',
  version_text_needed:'请用字符串保留完整版本号，例如 "1.10"。',
  software_or_description_needed:'请补充软件清单行或一句公告描述。'
};
const gap = (reason, pointer, fields = {}) => ({kind:'clarify', reason, hint:hints[reason], pointer, ...fields});

// Recover complete fields at the start of a pasted fragment. A quoted value
// must have a closing quote. An unterminated field is discarded as a whole.
function pastedJson(text) {
  const fragment = /^"[^"]+"\s*:/.test(text);
  if (fragment) text = '{' + text;
  try { return {document: JSON.parse(text), partial: fragment}; } catch {}
  let quoted = false, escaped = false, prefix = null;
  const closers = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') {
      if (closers.length >= 16) return null;
      closers.push(ch === '{' ? '}' : ']');
    } else if (ch === '}' || ch === ']') {
      if (closers.pop() !== ch) return null;
    } else if (ch === ',') prefix = text.slice(0, i) + [...closers].reverse().join('');
  }
  const suffix = [...closers].reverse().join('');
  for (const candidate of [!quoted && /["}\]]$/.test(text) && text + suffix, prefix]) {
    if (candidate) {
      try { return {document: JSON.parse(candidate), partial: true}; } catch {}
    }
  }
  return null;
}

function interpretBulletinInput(body, inventory = {components: []}) {
  const components = inventory.components;
  let partial = false, visited = 0;
  const requests = [];
  const push = item => { if (requests.length >= 8) invalid(); requests.push(item); };
  function select(name, version, pointer, fields = {}) {
    const available = components.filter(c => c.name && normalized(c.name) === normalized(name) &&
      !c.requires_identity_review && (!fields.vendor || normalized(c.vendor || '') === normalized(fields.vendor)) &&
      (!fields.ecosystem || normalized(c.ecosystem || '') === normalized(fields.ecosystem)));
    const matches = version ? available.filter(c => c.version === version) : available;
    if (matches.length === 1) push({kind:'inventory', component:matches[0], pointer, name, version, ...fields});
    else {
      const suggestions = name.length >= 3 && !available.length ? [...new Set(components.filter(c =>
        c.name && !c.requires_identity_review && normalized(c.name).includes(normalized(name))).map(c => c.name))].slice(0, 5) : [];
      push(gap(!available.length ? 'component_not_registered' : !matches.length ? 'inventory_version_disagrees' :
        'several_inventory_entries', pointer, {name, version, ...fields, ...(suggestions.length ? {suggestions} : {})}));
    }
  }
  function line(value, pointer) {
    const s = value.trim();
    if (!s || s.length > 4096 || !s.isWellFormed() || s.includes('\0')) invalid();
    if (versionOnly.test(s)) return push(gap('software_name_needed', pointer, {version:s}));
    if (components.some(c => c.name && normalized(c.name) === normalized(s))) return select(s, null, pointer);
    const parts = s.match(packageLine);
    if (parts) return select(parts[1], parts[2], pointer);
    if (/^[\w@./:+~-]+$/u.test(s)) return select(s, null, pointer);
    push({kind:'description', text:s, pointer});
  }
  function walk(value, pointer, depth) {
    if (++visited > 256 || depth > 12) invalid();
    if (Array.isArray(value)) {
      for (const [i, entry] of value.entries()) walk(entry, pointer + '/' + i, depth + 1);
    } else if (value && typeof value === 'object') {
      const entries = Object.entries(value);
      const strings = entries.filter(([,v]) => typeof v === 'string' && v.trim());
      const fields = keys => strings.filter(([k]) => keys.includes(k));
      let foundNames = fields(names);
      if (!foundNames.length) foundNames = strings.filter(([k, v]) => !descriptions.includes(k) && !current.includes(k) &&
        !/(?:plan|target|previous|old|schema|specVersion|vendor|ecosystem|note|password|token|计划|拟用|历史|备注|凭据)/i.test(k) &&
        components.some(c => c.name && normalized(c.name) === normalized(v)));
      const versions = fields(current);
      const unique = group => [...new Set(group.map(([,v]) => v.trim()))];
      const description = fields(descriptions)[0];
      if (foundNames.length) {
        if (entries.some(([k,v]) => current.includes(k) && typeof v !== 'string' && v != null)) push(gap('version_text_needed', pointer));
        else if (unique(foundNames).length > 1 || unique(versions).length > 1) push(gap('conflicting_fields', pointer));
        else {
          const [key, name] = foundNames[0];
          const fields = {name_pointer:pointer + '/' + pointerKey(key)};
          if (versions.length) fields.version_pointer = pointer + '/' + pointerKey(versions[0][0]);
          for (const key of ['vendor', 'ecosystem']) if (typeof value[key] === 'string') fields[key] = value[key];
          if (name.length > 300 || versions.some(([,v]) => v.length > 300)) invalid();
          const packed = !components.some(c => c.name && normalized(c.name) === normalized(name)) && name.trim().match(packageLine);
          if (packed && versions.length && versions[0][1].trim() !== packed[2]) push(gap('conflicting_fields', pointer));
          else select(packed ? packed[1] : name.trim(), versions[0]?.[1].trim() || packed?.[2] || null, pointer, fields);
        }
        if (description && requests.at(-1)?.kind === 'clarify') line(description[1], pointer + '/' + pointerKey(description[0]));
      } else {
        if (description) line(description[1], pointer + '/' + pointerKey(description[0]));
        else if (versions.length) push(gap('software_name_needed', pointer, {version:versions[0][1]}));
      }
      for (const [k, child] of entries) {
        if (child && typeof child === 'object' && !/^(?:metadata|备注|credentials|auth|headers|config)$/i.test(k)) {
          walk(child, pointer + '/' + pointerKey(k), depth + 1);
        }
      }
    } else if (typeof value === 'string') line(value, pointer);
  }
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.length > 16384) invalid();
    if (/^[{\[]|^"[^"]+"\s*:/.test(trimmed)) {
      const parsed = pastedJson(trimmed);
      if (!parsed) return {partial:true, requests:[gap('incomplete_fields', '')]};
      partial = parsed.partial;
      body = parsed.document;
    }
  }
  walk(body, '', 0);
  if (!requests.length) push(gap('software_or_description_needed', ''));
  return {partial, requests};
}

module.exports = {interpretBulletinInput};
