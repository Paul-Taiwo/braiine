-- BM25 full-text search columns (generated; not expressible in Prisma schema)
ALTER TABLE facts ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(key, '') || ' ' || coalesce((value_json->>'value')::text, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_facts_tsv ON facts USING GIN(search_tsv);

ALTER TABLE entities ADD COLUMN IF NOT EXISTS search_tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(name, '') || ' ' || coalesce(entity_type, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS idx_entities_tsv ON entities USING GIN(search_tsv);

-- updated_at auto-update trigger (Prisma's @updatedAt only fires through
-- the Prisma client; raw SQL writes need this DB-side trigger).
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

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
