-- Standalone, additive migration. Execute as a schema owner, never as Memz's app role.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(1734702693, 1);
CREATE SCHEMA IF NOT EXISTS cve;
REVOKE ALL ON SCHEMA cve FROM PUBLIC;
CREATE TABLE IF NOT EXISTS cve.observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('cvelist','nvd','ghsa','kev','circl')),
  source_id text NOT NULL,
  cve_id text NOT NULL CHECK (cve_id ~ '^CVE-[0-9]{4}-[0-9]{4,}$'),
  source_url text NOT NULL,
  source_modified timestamptz,
  fetched_at timestamptz NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  raw jsonb NOT NULL,
  normalized jsonb NOT NULL,
  UNIQUE (source, source_id, cve_id, sha256),
  UNIQUE (id, source, source_id, cve_id)
);
CREATE TABLE IF NOT EXISTS cve.records (
  source text NOT NULL,
  source_id text NOT NULL,
  cve_id text NOT NULL,
  observation_id bigint NOT NULL,
  normalized jsonb NOT NULL,
  last_seen timestamptz NOT NULL,
  search_vector tsvector GENERATED ALWAYS AS
    (to_tsvector('simple'::regconfig, normalized->>'search_text')) STORED,
  PRIMARY KEY (source, source_id, cve_id),
  FOREIGN KEY (observation_id, source, source_id, cve_id)
    REFERENCES cve.observations(id, source, source_id, cve_id)
);
CREATE INDEX IF NOT EXISTS cve_records_id ON cve.records(cve_id);
CREATE INDEX IF NOT EXISTS cve_records_search ON cve.records USING gin(search_vector);
CREATE INDEX IF NOT EXISTS cve_records_fields ON cve.records USING gin(normalized jsonb_path_ops);
-- A current-record projection for lazy tree navigation. Original observations stay immutable.
-- Classification is explicit navigation policy, never evidence of affectedness.
CREATE OR REPLACE FUNCTION cve.facets_for(document jsonb)
RETURNS TABLE(stack text, service text, vendor text, product text, ecosystem text, cwe text)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  WITH products AS (
    SELECT DISTINCT
      CASE WHEN length(a->>'vendor') BETWEEN 1 AND 300 THEN lower(btrim(a->>'vendor')) ELSE '' END vendor,
      CASE WHEN length(COALESCE(a->>'product',a->'package'->>'name')) BETWEEN 1 AND 300
        THEN lower(btrim(COALESCE(a->>'product',a->'package'->>'name'))) ELSE '' END product,
      CASE WHEN length(a->'package'->>'ecosystem') BETWEEN 1 AND 300
        THEN lower(btrim(a->'package'->>'ecosystem')) ELSE '' END ecosystem
    FROM jsonb_array_elements(CASE WHEN jsonb_array_length(document->'affected') > 0
      THEN document->'affected' ELSE '[{}]'::jsonb END) a
  ), weaknesses AS (
    SELECT DISTINCT value cwe FROM jsonb_array_elements_text(document->'cwes')
      WHERE value ~ '^CWE-[0-9]{1,10}$'
  )
  SELECT CASE
    WHEN product IN ('nginx','nginx open source','openresty','http_server','apache http server','apache httpd','httpd','iis','haproxy') THEN 'web'
    WHEN product IN ('mysql','mariadb','postgresql','postgres','sqlite','sql server','sql_server','microsoft sql server','oracle database') THEN 'sql'
    WHEN ecosystem = 'maven' OR product IN ('log4j','log4j-core','org.apache.logging.log4j:log4j-core','tomcat','spring framework') THEN 'java'
    WHEN ecosystem = 'npm' THEN 'javascript'
    WHEN ecosystem = 'pypi' THEN 'python'
    ELSE 'other' END,
    encode(sha256(convert_to(jsonb_build_array(vendor,product,ecosystem)::text,'UTF8')),'hex'),
    vendor,product,ecosystem,COALESCE(w.cwe,'unclassified')
  FROM products LEFT JOIN weaknesses w ON true
$fn$;
CREATE TABLE IF NOT EXISTS cve.facets (
  source text NOT NULL,
  source_id text NOT NULL,
  cve_id text NOT NULL,
  observation_id bigint NOT NULL,
  state text NOT NULL,
  stack text NOT NULL,
  service text NOT NULL CHECK (service ~ '^[a-f0-9]{64}$'),
  vendor text NOT NULL,
  product text NOT NULL,
  ecosystem text NOT NULL,
  cwe text NOT NULL,
  PRIMARY KEY (source,source_id,cve_id,service,cwe),
  FOREIGN KEY (source,source_id,cve_id) REFERENCES cve.records(source,source_id,cve_id) ON DELETE CASCADE,
  FOREIGN KEY (observation_id,source,source_id,cve_id) REFERENCES cve.observations(id,source,source_id,cve_id)
);
ALTER TABLE cve.facets ADD COLUMN IF NOT EXISTS state text;
UPDATE cve.facets f SET state=r.normalized->>'state' FROM cve.records r
  WHERE f.source=r.source AND f.source_id=r.source_id AND f.cve_id=r.cve_id
    AND f.state IS DISTINCT FROM r.normalized->>'state';
ALTER TABLE cve.facets ALTER COLUMN state SET NOT NULL;
CREATE INDEX IF NOT EXISTS cve_facets_tree ON cve.facets(stack,service,cwe,cve_id);
CREATE INDEX IF NOT EXISTS cve_facets_product ON cve.facets(product,vendor,cve_id);
CREATE INDEX IF NOT EXISTS cve_facets_cwe ON cve.facets(cwe,cve_id);

-- An observation can supply independent service and weakness tags without
-- specifying which service has which weakness. Record one source witness only
-- for pairs attributable to a single named component in the same scope.
CREATE OR REPLACE FUNCTION cve.catalog_named(label text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT coalesce(lower(btrim(label)), '') NOT IN
    ('', '*', '-', 'n/a', 'na', 'none', 'unknown', 'unspecified', 'not specified', 'not applicable',
     'multiple', 'various', 'all')
$fn$;
-- Discard an explicitly excluded component only when every declared status
-- agrees. Unknown, missing and malformed statuses must preserve ambiguity.
CREATE OR REPLACE FUNCTION cve.catalog_excluded_component(component jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT coalesce(component->>'defaultStatus'='unaffected',false) AND
    (NOT (component ? 'versions') OR (jsonb_typeof(component->'versions')='array' AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(component->'versions')='array'
        THEN component->'versions' ELSE '[]'::jsonb END) v
      WHERE jsonb_typeof(v->'version') IS DISTINCT FROM 'string' OR btrim(v->>'version')=''
        OR v->>'status' IS DISTINCT FROM 'unaffected'
        OR (v ? 'changes' AND (jsonb_typeof(v->'changes') IS DISTINCT FROM 'array' OR EXISTS (
          SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v->'changes')='array'
            THEN v->'changes' ELSE '[]'::jsonb END) ch
          WHERE jsonb_typeof(ch->'at') IS DISTINCT FROM 'string' OR btrim(ch->>'at')=''
            OR ch->>'status' IS DISTINCT FROM 'unaffected'
        )))
    )))
$fn$;
CREATE OR REPLACE FUNCTION cve.catalog_pairs(provider text, raw_doc jsonb, document jsonb)
RETURNS TABLE(service text, cwe text, scope text)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  WITH containers AS (
    SELECT '/containers/cna' path, raw_doc#>'{containers,cna}' item
    UNION ALL
    SELECT '/containers/adp/' || (a.n-1), a.item
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(raw_doc#>'{containers,adp}')='array'
      THEN raw_doc#>'{containers,adp}' ELSE '[]'::jsonb END) WITH ORDINALITY a(item,n)
  ), scopes AS (
    SELECT path,
      (SELECT jsonb_agg(a) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item->'affected')='array'
         THEN item->'affected' ELSE '[]'::jsonb END) a WHERE NOT cve.catalog_excluded_component(a)) affected,
      (SELECT jsonb_agg(coalesce(d->>'cweId', substring(d->>'description' FROM '^(CWE-[0-9]{1,10})(?:$|[ :])')))
       FROM jsonb_path_query(item, 'strict $.problemTypes[*].descriptions[*]', '{}', true) d) cwes
    FROM containers
    WHERE provider IN ('cvelist','circl') AND raw_doc->>'dataType'='CVE_RECORD'
      AND jsonb_typeof(item->'affected')='array'
    UNION ALL
    -- These source formats assign CWEs at bulletin level. They only yield
    -- a pair when the bulletin identifies a single component.
    SELECT CASE WHEN provider='kev' THEN '/cwes' WHEN provider='ghsa' THEN '/database_specific/cwe_ids'
                WHEN raw_doc ? 'cve' THEN '/cve/weaknesses' ELSE '/weaknesses' END,
      document->'affected', document->'cwes'
    WHERE (provider='kev' AND raw_doc ? 'cveID')
       OR (provider='ghsa' AND (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(raw_doc->'aliases')='array' THEN raw_doc->'aliases' ELSE '[]'::jsonb END)
               WHERE value ~ '^CVE-[0-9]{4}-[0-9]{4,}$')=1)
       OR (provider IN ('nvd','circl') AND coalesce(raw_doc->'cve',raw_doc) ? 'weaknesses')
  )
  SELECT f.service, f.cwe, min(s.path COLLATE "C")
  FROM scopes s CROSS JOIN LATERAL cve.facets_for(jsonb_build_object(
    'affected',coalesce(s.affected,'[]'::jsonb),'cwes',coalesce(s.cwes,'[]'::jsonb))) f
  WHERE s.cwes IS NOT NULL AND s.cwes <> '[]'::jsonb
    AND f.cwe <> 'unclassified' AND cve.catalog_named(f.product) AND cve.catalog_named(f.vendor)
    AND (SELECT count(DISTINCT jsonb_build_array(lower(btrim(a->>'vendor')),lower(btrim(a->>'product')),
             a->'packageName',a->'collectionURL',a->'package'))
         FROM jsonb_array_elements(s.affected) a)=1
  GROUP BY f.service,f.cwe
$fn$;

-- The offline upgrade may have a full historic corpus. Compute witnesses from
-- immutable originals once. Keep indexes and the new projection atomic with
-- the schema change; ordinary readers never reconstruct pairs from JSONB.
SET LOCAL statement_timeout = 0;
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid='cve.facets'::regclass
      AND attname='catalog_scope' AND NOT attisdropped) THEN
    ALTER TABLE cve.facets ADD COLUMN catalog_scope text NOT NULL DEFAULT '';
    UPDATE cve.facets f SET catalog_scope=p.scope
    FROM cve.records r JOIN cve.observations o ON o.id=r.observation_id
      CROSS JOIN LATERAL cve.catalog_pairs(r.source,o.raw,r.normalized) p
    WHERE (f.source,f.source_id,f.cve_id,f.service,f.cwe)=(r.source,r.source_id,r.cve_id,p.service,p.cwe);
  END IF;
END
$migration$;
CREATE INDEX IF NOT EXISTS cve_catalog_service ON cve.facets(service,cve_id) WHERE state='PUBLISHED';
CREATE INDEX IF NOT EXISTS cve_catalog_pair_cwe ON cve.facets(cwe,service,cve_id) WHERE catalog_scope<>'';
SET LOCAL statement_timeout = '60s';

-- Keep this relation inlinable. The chosen kind prunes unused UNION arms.
CREATE OR REPLACE FUNCTION cve.catalog_memberships()
RETURNS TABLE(kind text,source text,source_id text,cve_id text,observation_id bigint,state text,
              stack text,service text,vendor text,product text,ecosystem text,cwe text,scope text)
LANGUAGE sql STABLE PARALLEL SAFE AS $fn$
  SELECT 'service',f.source,f.source_id,f.cve_id,f.observation_id,f.state,
         f.stack,f.service,f.vendor,f.product,f.ecosystem,NULL::text,NULL::text
  FROM cve.facets f WHERE cve.catalog_named(f.product)
  UNION ALL
  SELECT 'service',f.source,f.source_id,f.cve_id,f.observation_id,f.state,
         NULL,NULL,NULL,NULL,NULL,NULL,NULL
  FROM cve.facets f WHERE NOT cve.catalog_named(f.product)
  UNION ALL
  SELECT 'cwe',f.source,f.source_id,f.cve_id,f.observation_id,f.state,
         NULL,NULL,NULL,NULL,NULL,f.cwe,NULL
  FROM cve.facets f WHERE f.cwe<>'unclassified'
  UNION ALL
  SELECT 'pair',f.source,f.source_id,f.cve_id,f.observation_id,f.state,
         f.stack,f.service,f.vendor,f.product,f.ecosystem,f.cwe,f.catalog_scope
  FROM cve.facets f WHERE f.catalog_scope<>''
$fn$;
CREATE OR REPLACE FUNCTION cve.refresh_facets() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  DELETE FROM cve.facets WHERE source=NEW.source AND source_id=NEW.source_id AND cve_id=NEW.cve_id;
  INSERT INTO cve.facets(source,source_id,cve_id,observation_id,state,stack,service,vendor,product,ecosystem,cwe,catalog_scope)
    WITH pairs AS MATERIALIZED (
      SELECT p.* FROM cve.observations o CROSS JOIN LATERAL cve.catalog_pairs(NEW.source,o.raw,NEW.normalized) p
      WHERE o.id=NEW.observation_id
    )
    SELECT NEW.source,NEW.source_id,NEW.cve_id,NEW.observation_id,NEW.normalized->>'state',f.*,coalesce(p.scope,'')
    FROM cve.facets_for(NEW.normalized) f LEFT JOIN pairs p USING(service,cwe);
  RETURN NEW;
END
$fn$;
-- Invoker permissions: the ingest role needs explicit projection INSERT/DELETE grants.
CREATE OR REPLACE TRIGGER cve_refresh_facets AFTER INSERT OR UPDATE OF normalized,observation_id ON cve.records
  FOR EACH ROW EXECUTE FUNCTION cve.refresh_facets();
-- Backfill pre-tree databases without changing observations, records or source checkpoints.
SET LOCAL statement_timeout = 0;
INSERT INTO cve.facets(source,source_id,cve_id,observation_id,state,stack,service,vendor,product,ecosystem,cwe,catalog_scope)
  SELECT r.source,r.source_id,r.cve_id,r.observation_id,r.normalized->>'state',f.*,coalesce(p.scope,'')
  FROM cve.records r JOIN cve.observations o ON o.id=r.observation_id
  CROSS JOIN LATERAL cve.facets_for(r.normalized) f
  LEFT JOIN LATERAL cve.catalog_pairs(r.source,o.raw,r.normalized) p ON (f.service,f.cwe)=(p.service,p.cwe)
  WHERE NOT EXISTS (SELECT 1 FROM cve.facets old WHERE old.source=r.source AND old.source_id=r.source_id AND old.cve_id=r.cve_id)
  ON CONFLICT DO NOTHING;
SET LOCAL statement_timeout = '60s';
-- Keep the watermark even when a GHSA removes its final CVE alias.
CREATE TABLE IF NOT EXISTS cve.source_state (
  source text NOT NULL,
  source_id text NOT NULL,
  source_modified timestamptz,
  sha256 text NOT NULL,
  fetched_at timestamptz NOT NULL,
  PRIMARY KEY (source, source_id)
);
CREATE TABLE IF NOT EXISTS cve.checkpoints (
  name text PRIMARY KEY,
  cursor jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Managed official snapshots: membership/blob identity plus the canonical raw JSON digest.
-- Updated atomically with each imported batch and its resume checkpoint.
CREATE TABLE IF NOT EXISTS cve.source_files (
  source text NOT NULL CHECK (source='cvelist'),
  cve_id text NOT NULL CHECK (cve_id ~ '^CVE-[0-9]{4}-[0-9]{4,}$'),
  path text NOT NULL,
  blob_oid text NOT NULL CHECK (blob_oid ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY(source,cve_id),
  UNIQUE(source,path)
);
CREATE TABLE IF NOT EXISTS cve.sync_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL CHECK (status IN ('running','complete','failed')),
  counts jsonb NOT NULL DEFAULT '{}',
  error_code text
);
-- Shared public vulnerability knowledge has no dependency on project memory/RLS.
-- No grants to PUBLIC or memz_app; grant dedicated readers/writers explicitly.
COMMIT;
