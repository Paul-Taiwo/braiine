CREATE TABLE IF NOT EXISTS projection_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  event_id TEXT NOT NULL REFERENCES event_log(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_id)
);

CREATE TABLE IF NOT EXISTS evidence_state (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES event_log(id) ON DELETE CASCADE,
  links_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_projection_jobs_status_available
  ON projection_jobs (status, available_at ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_projection_jobs_tenant_status
  ON projection_jobs (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_evidence_state_scope_updated
  ON evidence_state (tenant_id, scope_type, scope_id, updated_at DESC);
