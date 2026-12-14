CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  description TEXT,
  artifact_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'private',
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  project_id TEXT,
  vectorized BOOLEAN NOT NULL DEFAULT FALSE,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  parsed_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  stored_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_artifacts_tenant_type_scope
  ON artifacts (tenant_id, artifact_type, visibility, scope_type, scope_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_tenant_scope_created
  ON artifacts (tenant_id, scope_type, scope_id, created_at DESC);
