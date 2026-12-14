-- infra/migrations/011_entity_indexes_and_updated_at.down.sql

DROP TRIGGER IF EXISTS trg_facts_updated_at ON facts;
DROP TRIGGER IF EXISTS trg_tasks_updated_at ON tasks;
DROP TRIGGER IF EXISTS trg_commitments_updated_at ON commitments;
DROP TRIGGER IF EXISTS trg_conventions_updated_at ON conventions;

-- Do not drop set_updated_at() function — it may be used by other triggers.

DROP INDEX IF EXISTS idx_conventions_tenant_id;
DROP INDEX IF EXISTS idx_commitments_tenant_id;
DROP INDEX IF EXISTS idx_tasks_tenant_id;
DROP INDEX IF EXISTS idx_decisions_tenant_id;
DROP INDEX IF EXISTS idx_facts_tenant_key;
