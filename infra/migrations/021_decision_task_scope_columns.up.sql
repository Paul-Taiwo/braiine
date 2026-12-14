ALTER TABLE decisions ADD COLUMN IF NOT EXISTS scope_type TEXT NOT NULL DEFAULT 'org';
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS scope_id   TEXT NOT NULL DEFAULT 'system';
CREATE INDEX IF NOT EXISTS idx_decisions_tenant_scope ON decisions (tenant_id, scope_type, scope_id);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scope_type TEXT NOT NULL DEFAULT 'org';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scope_id   TEXT NOT NULL DEFAULT 'system';
CREATE INDEX IF NOT EXISTS idx_tasks_tenant_scope ON tasks (tenant_id, scope_type, scope_id);
