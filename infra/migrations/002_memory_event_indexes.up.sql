CREATE INDEX IF NOT EXISTS idx_memory_events_tenant_created_at
  ON memory_events (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_events_tenant_event_type_created_at
  ON memory_events (tenant_id, event_type, created_at DESC);
