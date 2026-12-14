-- Relevance-slice candidate selection needs an index-backed keyword match on decisions
-- and tasks (parity with facts.search_tsv). Generated tsvector + GIN index.
ALTER TABLE "decisions" ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(rationale, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS "idx_decisions_tsv" ON "decisions" USING GIN ("search_tsv");

ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(status, ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS "idx_tasks_tsv" ON "tasks" USING GIN ("search_tsv");
