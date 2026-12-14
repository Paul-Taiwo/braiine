ALTER TABLE facts ADD COLUMN IF NOT EXISTS project_id TEXT;
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS project_id TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id TEXT;

CREATE INDEX IF NOT EXISTS idx_facts_tenant_project_updated
  ON facts (tenant_id, project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_decisions_tenant_project_created
  ON decisions (tenant_id, project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_tenant_project_updated
  ON tasks (tenant_id, project_id, updated_at DESC);
