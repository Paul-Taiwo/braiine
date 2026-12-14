-- infra/migrations/011_entity_indexes_and_updated_at.up.sql

-- Tenant-scoped indexes on entity tables (full table scans without these)
CREATE INDEX IF NOT EXISTS idx_facts_tenant_key
  ON facts (tenant_id, key);

CREATE INDEX IF NOT EXISTS idx_decisions_tenant_id
  ON decisions (tenant_id);

CREATE INDEX IF NOT EXISTS idx_tasks_tenant_id
  ON tasks (tenant_id);

CREATE INDEX IF NOT EXISTS idx_commitments_tenant_id
  ON commitments (tenant_id);

CREATE INDEX IF NOT EXISTS idx_conventions_tenant_id
  ON conventions (tenant_id);

-- updated_at auto-update trigger function (shared, created once)
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger to tables that have updated_at (facts, tasks, commitments, conventions)
-- decisions has no updated_at column — intentionally excluded
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['facts', 'tasks', 'commitments', 'conventions'] LOOP
    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_%1$s_updated_at ON %1$s;
       CREATE TRIGGER trg_%1$s_updated_at
         BEFORE UPDATE ON %1$s
         FOR EACH ROW EXECUTE FUNCTION set_updated_at();',
      t
    );
  END LOOP;
END;
$$;
