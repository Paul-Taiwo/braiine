CREATE TABLE IF NOT EXISTS document_uploads (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id),
  user_id        TEXT NOT NULL,
  original_name  TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL,
  storage_key    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'queued',
  artifact_id    TEXT,
  error_message  TEXT,
  extract_text   BOOLEAN NOT NULL DEFAULT true,
  run_llm_extraction BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_uploads_tenant_status
  ON document_uploads (tenant_id, status, created_at DESC);
