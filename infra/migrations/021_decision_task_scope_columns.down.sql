DROP INDEX IF EXISTS idx_tasks_tenant_scope;
ALTER TABLE tasks DROP COLUMN IF EXISTS scope_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS scope_type;

DROP INDEX IF EXISTS idx_decisions_tenant_scope;
ALTER TABLE decisions DROP COLUMN IF EXISTS scope_id;
ALTER TABLE decisions DROP COLUMN IF EXISTS scope_type;
