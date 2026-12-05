'use strict';
const {CVE_ID} = require('./normalize');

// Equivalence here is for finding passages on the same topic. The returned
// evidence always quotes the bulletin's own wording.
const vocabulary = [
  ['password', 'passwords', 'credential', 'credentials', '密码', '口令', '凭据', '凭证'],
  ['log', 'logs', 'logging', 'logged', '日志'],
  ['backup', 'backups', '备份'],
  ['plugin', 'plugins', '插件'],
  ['plaintext', 'cleartext', '明文'],
  ['archive', 'archives', '压缩包', '归档'],
  ['file', 'files', '文件'],
  ['cache', 'caches', 'cached', '缓存'],
  ['memory', '内存'],
  ['crash', 'crashes', 'crashed', '崩溃'],
  ['certificate', 'certificates', '证书'],
  ['permission', 'permissions', '权限'],
  ['account', 'accounts', '账户', '账号'],
  ['email', 'emails', '邮箱', '邮件'],
  ['session', 'sessions', '会话']
];
const aliases = new Map(vocabulary.flatMap(words => words.map(word => [word, words[0]])));
const equivalents = new Map(vocabulary.map(group => [group[0], group]));
const compounds = new RegExp([...aliases.keys()].filter(word => /\p{Script=Han}/u.test(word))
  .sort((a, b) => b.length - a.length).join('|'), 'gu');
const segmenter = new Intl.Segmenter('zh', {granularity: 'word'});
const stopwords = new Set(('a an the and or for with from of in on to at as by it its is are was were ' +
  'be been being that which can may might could allows allow issue issues vulnerability vulnerabilities ' +
  'advisory advisories security affected affects software version versions find about ' +
  '一个 这个 那个 好像 可能 应该 记得 忘了 名字 问题 漏洞 公告 安全 查询 帮我 软件 版本').split(' '));
const excerptLength = 280;

function* ordinaryWords(text, offset) {
  for (const {isWordLike, segment, index} of segmenter.segment(text)) {
    if (!isWordLike || segment.length < 2 || !/\p{L}/u.test(segment)) continue;
    const key = segment.normalize('NFKC').toLowerCase();
    if (!stopwords.has(key) && !/^v?\d+(?:\.\d+)*$/u.test(key)) {
      yield {term: aliases.get(key) || key, raw: segment, index: offset + index};
    }
  }
}

function* words(text) {
  // ICU can split a compound such as 插件 into individual characters.
  // Recognize the vocabulary first, segmenting the remaining prose normally.
  let offset = 0;
  for (const match of text.matchAll(compounds)) {
    yield* ordinaryWords(text.slice(offset, match.index), offset);
    yield {term: aliases.get(match[0]), raw: match[0], index: match.index};
    offset = match.index + match[0].length;
  }
  yield* ordinaryWords(text.slice(offset), offset);
}

function bulletinSearchTerms(query) {
  if (typeof query !== 'string') throw new TypeError('INVALID_BULLETIN_SEARCH');
  const limit = 64;
  const tokens = [...words(query)];
  const selected = new Set();
  // Cover the user's terms and their canonical translations before expanding
  // alternate spellings, so one large synonym group cannot crowd out another.
  for (const token of tokens) {
    for (const form of [token.raw.normalize('NFKC').toLowerCase(), token.term]) {
      if (selected.size < limit) selected.add(form);
    }
  }
  for (const term of new Set(tokens.map(token => token.term))) {
    for (const word of equivalents.get(term) || []) {
      if (selected.size === limit) return [...selected];
      selected.add(word);
    }
  }
  return [...selected];
}

function passage(text, terms, matched) {
  const hits = [];
  for (const word of words(text)) {
    if (terms.has(word.term)) {
      hits.push(word);
      if (!matched.has(word.term)) matched.set(word.term, word.raw);
    }
  }
  // Choose the contiguous excerpt with the most distinct matching terms.
  const window = new Map();
  let left = 0, best = 0, start = 0;
  for (let right = 0; right < hits.length; right++) {
    const hit = hits[right];
    const end = hit.index + hit.raw.length;
    window.set(hit.term, (window.get(hit.term) || 0) + 1);
    while (left < right && end - hits[left].index > excerptLength) {
      const term = hits[left++].term;
      const count = window.get(term) - 1;
      if (count) window.set(term, count);
      else window.delete(term);
    }
    if (window.size > best) {
      best = window.size;
      start = Math.max(0, end - excerptLength, Math.min(hits[left].index - 40, text.length - excerptLength));
    }
  }
  return {count: best, excerpt: text.slice(start, start + excerptLength)};
}

function rankBulletins(query, documents) {
  if (typeof query !== 'string' || !Array.isArray(documents)) throw new TypeError('INVALID_BULLETIN_SEARCH');
  const terms = new Set(Array.from(words(query), word => word.term));
  if (!terms.size || !documents.length) return [];

  const frequencies = new Map();
  const candidates = [];
  for (const {cve_id, title = '', description = ''} of documents) {
    if (!CVE_ID.test(cve_id) || typeof title !== 'string' || typeof description !== 'string') {
      throw new TypeError('INVALID_BULLETIN_DOCUMENT');
    }
    const matched = new Map();
    const heading = passage(title, terms, matched);
    const body = passage(description, terms, matched);
    if (!matched.size) continue;
    for (const term of matched.keys()) frequencies.set(term, (frequencies.get(term) || 0) + 1);
    candidates.push({cve_id, matched, excerpt: (body.count >= heading.count ? body : heading).excerpt});
  }
  const weights = new Map();
  let totalWeight = 0;
  for (const term of terms) {
    const weight = 1 + Math.log((1 + documents.length) / (1 + (frequencies.get(term) || 0)));
    weights.set(term, weight);
    totalWeight += weight;
  }
  const results = candidates.map(({cve_id, matched, excerpt}) => {
    let overlap = 0;
    for (const term of matched.keys()) overlap += weights.get(term);
    return {cve_id, score: overlap / totalWeight, matched_terms: [...matched.values()], excerpt};
  });
  results.sort((a, b) => b.score - a.score || a.cve_id.localeCompare(b.cve_id) || a.excerpt.localeCompare(b.excerpt));
  const seen = new Set();
  return results.filter(({cve_id}) => {
    if (seen.has(cve_id)) return false;
    seen.add(cve_id);
    return true;
  });
}

module.exports = {rankBulletins, bulletinSearchTerms};
