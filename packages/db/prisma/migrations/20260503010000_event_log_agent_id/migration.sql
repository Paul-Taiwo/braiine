ALTER TABLE event_log ADD COLUMN IF NOT EXISTS agent_id TEXT;
CREATE INDEX IF NOT EXISTS idx_event_log_tenant_agent_created
  ON event_log (tenant_id, agent_id, created_at DESC);
