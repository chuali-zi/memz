'use strict';
const {getCheckpoint, transaction} = require('./store');
const {CHECKPOINT} = require('./managed-sync');
const {assessPatchEvidence, inventoryProductNames} = require('./patch-evidence');
const {rankBulletins, bulletinSearchTerms} = require('./bulletin-text');

const candidateLimit = 48;
const resultLimit = 5;
const passageLimit = 10;
const passageLength = 4000;

async function withCoverage(pool, work) {
  return transaction(pool, async client => {
    const cursor = await getCheckpoint(client, CHECKPOINT);
    const result = await work(client);
    return {source: 'cvelist', coverage: cursor?.pending ? 'partial_update' :
      cursor?.completed?.verified ? 'verified_at_last_completed_sync' : 'not_verified',
      last_verified_commit: cursor?.completed?.commit ?? null,
      last_verified_at: cursor?.completed?.completed_at ?? null,
      candidate_limit: candidateLimit, result_limit: resultLimit, ...result};
  }, {readOnly: true});
}

function citation(row) {
  return {source: 'cvelist', cve_id: row.cve_id, title: row.title,
    observation_id: row.observation_id, observation_path: '/api/cve/observations/' + row.observation_id,
    source_url: row.source_url, source_modified: row.source_modified, sha256: row.sha256};
}

// Build the OR query from individually parsed SQL parameters. The GIN-backed
// column also indexes metadata; the second pass requires an actual text quote.
const textCandidates = `
  WITH tokens AS (
    SELECT plainto_tsquery('simple', term)::text AS parsed FROM unnest($1::text[]) AS term
  ), q AS (
    SELECT string_agg(parsed, ' | ')::tsquery query FROM tokens WHERE parsed <> ''
  ), selected AS MATERIALIZED (
    SELECT r.cve_id,r.observation_id,ts_rank(r.search_vector,q.query) weight
    FROM cve.records r CROSS JOIN q
    WHERE r.source='cvelist' AND r.source_id=r.cve_id AND r.normalized->>'state'='PUBLISHED'
      AND r.search_vector @@ q.query
    ORDER BY weight DESC,r.cve_id LIMIT $2
  )
  SELECT s.cve_id,o.id::text observation_id,o.source_url,o.source_modified,o.sha256,
    left(o.normalized->>'title',400) title, p.passages
  FROM selected s JOIN cve.observations o ON o.id=s.observation_id
  CROSS JOIN LATERAL (
    WITH blocks AS (
      SELECT '/containers/cna' base, o.raw#>'{containers,cna}' block, 0::bigint seq
      UNION ALL
      SELECT '/containers/adp/' || (a.ord-1),a.val,a.ord FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(o.raw#>'{containers,adp}')='array' THEN o.raw#>'{containers,adp}' ELSE '[]'::jsonb END
      ) WITH ORDINALITY a(val,ord)
    ), fields AS (
      SELECT b.seq,f.idx,b.base || f.suffix pointer,f.value FROM blocks b CROSS JOIN LATERAL (
        SELECT '/title' suffix,b.block->>'title' value,0::bigint idx
        UNION ALL
        SELECT '/descriptions/' || (d.ord-1) || '/value',d.val->>'value',d.ord FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(b.block->'descriptions')='array' THEN b.block->'descriptions' ELSE '[]'::jsonb END
        ) WITH ORDINALITY d(val,ord)
      ) f WHERE f.value <> '' ORDER BY b.seq,f.idx LIMIT $3
    )
    SELECT jsonb_agg(jsonb_build_object('pointer',pointer,'text',left(value,$4),
      'clipped',length(value)>$4) ORDER BY seq,idx) passages FROM fields
  ) p ORDER BY s.weight DESC,s.cve_id`;

async function findBulletins(pool, description) {
  if (typeof description !== 'string' || description.length > 4096 || !description.isWellFormed() ||
      description.includes('\0')) throw Object.assign(new Error('INVALID_DESCRIPTION'), {status: 400});
  const terms = bulletinSearchTerms(description);
  return withCoverage(pool, async client => {
    const rows = terms.length ? (await client.query(textCandidates,
      [terms, candidateLimit + 1, passageLimit + 1, passageLength])).rows : [];
    const documents = [];
    const citations = new Map();
    let passagesTruncated = false;
    for (const row of rows.slice(0, candidateLimit)) {
      const passages = row.passages || [];
      citations.set(row.cve_id, row);
      passagesTruncated ||= passages.length > passageLimit || passages.some(item => item.clipped);
      for (const passage of passages.slice(0, passageLimit)) {
        documents.push({cve_id: row.cve_id, description: passage.text});
      }
    }
    const ranked = rankBulletins(description, documents);
    const items = ranked.slice(0, resultLimit).map(hit => {
      const row = citations.get(hit.cve_id);
      const passage = row.passages.find(p => p.text.includes(hit.excerpt) && hit.matched_terms.every(term => p.text.includes(term)));
      return {...citation(row), ...hit, excerpt_pointer: passage.pointer,
        match_reason: '公告原文中的“' + hit.matched_terms.slice(0, 5).join('”“') + '”与输入描述相符。'};
    });
    return {ordering: 'bulletin_text_relevance', items, candidates_examined: citations.size,
      candidates_truncated: rows.length > candidateLimit, results_truncated: ranked.length > resultLimit,
      passages_truncated: passagesTruncated};
  });
}

const componentCandidates = `
  WITH matches AS (
    SELECT f.cve_id,f.observation_id FROM cve.facets f
    WHERE f.source='cvelist' AND f.source_id=f.cve_id AND f.state='PUBLISHED' AND f.product=ANY($1::text[])
    UNION
    SELECT r.cve_id,r.observation_id FROM cve.records r
    WHERE r.source='cvelist' AND r.source_id=r.cve_id AND r.normalized->>'state'='PUBLISHED'
      AND r.normalized @> $2::jsonb
  )
  SELECT m.cve_id,o.id::text observation_id,o.source_url,o.source_modified,o.sha256,
    left(o.normalized->>'title',400) title FROM matches m JOIN cve.observations o ON o.id=m.observation_id
  ORDER BY o.source_modified DESC NULLS LAST,m.cve_id LIMIT $3`;

function matchExplanation(component, finding) {
  const product = '公告明确列出与登记组件“' + component.name + '”相符的产品或软件包';
  if (finding.status === 'affected' || finding.status === 'unaffected') {
    const label = finding.status === 'affected' ? '受影响' : '不受影响';
    return {level: 0, reason: product + '，发布者的声明将登记版本“' + component.version + '”列为' + label + '。'};
  }
  if (finding.evidence.some(statement => ['affected','unaffected'].includes(statement.version_relation))) {
    return {level: 1, reason: product + '，有可比对的版本声明，产品身份、适用条件或来源分歧仍需核实。'};
  }
  return {level: 2, reason: product + '，现有版本证据不足以判断登记版本。'};
}

// component is resolved by the caller against its host-loaded maintenance
// inventory. Its registered version is the input to publisher-statement review.
async function reviewRegisteredComponent(pool, component) {
  if (!component?.name || component.requires_identity_review || !component.input_pointer) {
    throw Object.assign(new Error('REGISTERED_COMPONENT_REQUIRED'), {status: 400});
  }
  return withCoverage(pool, async client => {
    const {rows} = await client.query(componentCandidates, [inventoryProductNames(component.name),
      JSON.stringify({affected: [{packageName: component.name}]}), candidateLimit + 1]);
    const selected = rows.slice(0, candidateLimit);
    const reviewed = [];
    for (let start = 0; start < selected.length; start += 4) {
      const batch = selected.slice(start, start + 4);
      const {rows: observations} = await client.query('SELECT id::text,raw FROM cve.observations WHERE id=ANY($1::bigint[])',
        [batch.map(row => row.observation_id)]);
      const byId = new Map(observations.map(row => [row.id, row.raw]));
      for (const row of batch) {
        const finding = assessPatchEvidence(component, byId.get(row.observation_id));
        if (!finding.evidence.length || finding.reason === 'vendor_mismatch') continue;
        const match = matchExplanation(component, finding);
        reviewed.push({level: match.level, item: {...citation(row), status: finding.status, reason: finding.reason,
          match_reason: match.reason,
          statements: finding.evidence.slice(0, 2), statement_count: finding.evidence.length,
          references: finding.references.slice(0, 3), reference_count: finding.references.length,
          condition_pointers: (finding.conditions || []).slice(0, 8)}});
      }
    }
    // Stable sort retains the SQL source-date and CVE-ID order for equal
    // evidence. Explicit applicability and explicit exclusion share one tier.
    reviewed.sort((a, b) => a.level - b.level);
    return {ordering: 'publisher_evidence_then_source_modified', items: reviewed.slice(0, resultLimit).map(row => row.item),
      input_pointer: component.input_pointer, candidates_examined: selected.length,
      candidates_truncated: rows.length > candidateLimit, results_truncated: reviewed.length > resultLimit};
  });
}

module.exports = {findBulletins, reviewRegisteredComponent};
