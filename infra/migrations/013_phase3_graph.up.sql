-- Phase 3: cross-entity graph traversal + BM25 hybrid retrieval

CREATE TABLE IF NOT EXISTS entity_edges (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  from_id     TEXT NOT NULL,
  from_type   TEXT NOT NULL,
  to_id       TEXT NOT NULL,
  to_type     TEXT NOT NULL,
  edge_kind   TEXT NOT NULL,
  weight      FLOAT NOT NULL DEFAULT 1.0,
  meta_json   JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_entity_edges
  ON entity_edges(tenant_id, from_id, to_id, edge_kind);
CREATE INDEX IF NOT EXISTS idx_entity_edges_from
  ON entity_edges(tenant_id, from_id, edge_kind);
CREATE INDEX IF NOT EXISTS idx_entity_edges_to
  ON entity_edges(tenant_id, to_id, edge_kind);

-- BM25 full-text search columns
ALTER TABLE facts ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(key, '') || ' ' || coalesce((value_json->>'value')::text, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_facts_tsv ON facts USING GIN(search_tsv);

ALTER TABLE entities ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(name, '') || ' ' || coalesce(entity_type, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_entities_tsv ON entities USING GIN(search_tsv);

-- BOLA fix: scope isolation on facts
ALTER TABLE facts ADD COLUMN IF NOT EXISTS scope_type TEXT NOT NULL DEFAULT 'org';
ALTER TABLE facts ADD COLUMN IF NOT EXISTS scope_id  TEXT NOT NULL DEFAULT 'system';
CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(tenant_id, scope_type, scope_id);

-- Agent identity: track which AI tool wrote each fact (derived from JWT client_id)
ALTER TABLE facts ADD COLUMN IF NOT EXISTS agent_id TEXT;
