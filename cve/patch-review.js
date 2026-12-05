'use strict';
const {getCheckpoint, transaction} = require('./store');
const {CHECKPOINT} = require('./managed-sync');
const {assessPatchEvidence} = require('./patch-evidence');

function parseAdvisories(value) {
  if (value === undefined) return [];
  if (typeof value !== 'string' || value.length > 4096) throw new Error('INVALID_ADVISORY_IDS');
  const ids = [...new Set(value.split(',').map(id => id.trim().toUpperCase()))];
  if (ids.length > 128 || ids.some(id => !/^CVE-\d{4}-\d{4,19}$/.test(id))) throw new Error('INVALID_ADVISORY_IDS');
  return ids;
}

function reviewStatement(component, row, cveId) {
  if (!row) return {cve_id: cveId, status: 'unknown', reason: 'advisory_not_in_local_official_records'};
  const citation = {cve_id: cveId, observation_id: row.observation_id, sha256: row.sha256,
    observation_path: '/api/cve/observations/' + row.observation_id, source_state: row.raw.cveMetadata?.state,
    source_url: row.source_url, source_modified: row.source_modified, fetched_at: row.fetched_at};
  const finding = assessPatchEvidence(component, row.raw);
  return {...citation, status: finding.status, reason: finding.reason,
    statements: finding.evidence.slice(0, 3), statement_count: finding.evidence.length,
    condition_pointers: (finding.conditions || []).slice(0, 8),
    references: finding.references.slice(0, 3), reference_count: finding.references.length};
}

// Reconcile existing SBOM findings or bulletins selected by the maintainer.
// Each lookup uses the official record key and pins its current observation.
async function reviewInventory(pool, inventory, advisories = []) {
  const byId = new Map();
  let comparisons = 0;
  const reviews = inventory.components.map(component => {
    const ids = [...new Set([...(component.advisory_ids || []), ...advisories])];
    const review = {component, review_status: 'reviewed_requested_advisories', advisories: []};
    if (!component.name || component.requires_identity_review) review.review_status = 'clarify_inventory_identity';
    else if (!ids.length) review.review_status = 'advisory_ids_required';
    else {
      comparisons += ids.length;
      if (comparisons > 1000) throw new Error('INVENTORY_REVIEW_TOO_LARGE');
      for (const id of ids) {
        if (!byId.has(id)) byId.set(id, []);
        const position = review.advisories.length;
        review.advisories.push(null);
        byId.get(id).push({review, position});
      }
    }
    return review;
  });
  return transaction(pool, async client => {
    const cursor = await getCheckpoint(client, CHECKPOINT);
    const ids = [...byId.keys()];
    // Read small batches so a single report never loads all raw bulletins at once.
    for (let start = 0; start < ids.length; start += 8) {
      const batch = ids.slice(start, start + 8);
      const {rows} = await client.query(`SELECT o.cve_id,o.id::text observation_id,o.sha256,
        o.source_url,o.source_modified,o.fetched_at,o.raw FROM cve.records r
        JOIN cve.observations o ON o.id=r.observation_id
        WHERE r.source='cvelist' AND r.cve_id=ANY($1::text[]) AND r.source_id=r.cve_id`, [batch]);
      const records = new Map(rows.map(row => [row.cve_id, row]));
      for (const id of batch) {
        for (const {review, position} of byId.get(id)) {
          review.advisories[position] = reviewStatement(review.component, records.get(id), id);
        }
      }
    }
    return {schema: 'memz.cve.patch-review.v1', input_format: inventory.format, spec_version: inventory.spec_version,
      input_sha256: inventory.input_sha256 ?? null,
      scope: 'Local CVE5 publisher statements for specified software inventory and advisories. Status describes the bulletin. Deployment and distribution patches require independent evidence.',
      coverage: cursor?.pending ? 'partial_update' : cursor?.completed?.verified ? 'verified_at_last_completed_sync' : 'not_verified',
      last_verified_commit: cursor?.completed?.commit ?? null, last_verified_at: cursor?.completed?.completed_at ?? null, reviews};
  }, {readOnly: true});
}

module.exports = {parseAdvisories, reviewInventory};
