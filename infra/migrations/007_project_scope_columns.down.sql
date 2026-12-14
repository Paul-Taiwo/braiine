DROP INDEX IF EXISTS idx_tasks_tenant_project_updated;
DROP INDEX IF EXISTS idx_decisions_tenant_project_created;
DROP INDEX IF EXISTS idx_facts_tenant_project_updated;

ALTER TABLE tasks DROP COLUMN IF EXISTS project_id;
ALTER TABLE decisions DROP COLUMN IF EXISTS project_id;
ALTER TABLE facts DROP COLUMN IF EXISTS project_id;
