CREATE TABLE IF NOT EXISTS event_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  project_id TEXT,
  workflow_id TEXT,
  entity_id TEXT,
  event_type TEXT NOT NULL,
  actor_id TEXT,
  source_type TEXT,
  source_ref TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  provenance_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS event_links (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  event_id TEXT NOT NULL REFERENCES event_log(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  linked_event_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_id, link_type, target_ref)
);

CREATE TABLE IF NOT EXISTS working_state (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  state_key TEXT NOT NULL,
  state_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  version BIGINT NOT NULL DEFAULT 1,
  source_event_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope_type, scope_id, state_key)
);

CREATE TABLE IF NOT EXISTS conventions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  project_id TEXT,
  workflow_id TEXT,
  entity_id TEXT,
  category TEXT,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, scope_type, scope_id, key)
);

CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  project_id TEXT,
  workflow_id TEXT,
  entity_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  owner_id TEXT,
  due_at TIMESTAMPTZ,
  source_event_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_event_log_tenant_scope_created
  ON event_log (tenant_id, scope_type, scope_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_event_log_tenant_event_type_created
  ON event_log (tenant_id, event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_event_links_tenant_event
  ON event_links (tenant_id, event_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_event_links_tenant_linked_event
  ON event_links (tenant_id, linked_event_id)
  WHERE linked_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_working_state_tenant_scope
  ON working_state (tenant_id, scope_type, scope_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_conventions_tenant_scope_category
  ON conventions (tenant_id, scope_type, scope_id, category, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_commitments_tenant_scope_status
  ON commitments (tenant_id, scope_type, scope_id, status, updated_at DESC);
