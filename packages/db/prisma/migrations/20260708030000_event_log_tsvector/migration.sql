-- Timeline search matched payload_json::text with a leading-wildcard ILIKE — an
-- unindexable full scan on the busiest table. Index the human-readable payload fields
-- + event_type as a generated tsvector with a GIN index instead.
ALTER TABLE "event_log" ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english',
      coalesce(event_type, '') || ' ' ||
      coalesce(payload_json->>'summary', '') || ' ' ||
      coalesce(payload_json->>'label', '') || ' ' ||
      coalesce(payload_json->>'text', '') || ' ' ||
      coalesce(payload_json->>'title', ''))
  ) STORED;
CREATE INDEX IF NOT EXISTS "idx_event_log_tsv" ON "event_log" USING GIN ("search_tsv");
