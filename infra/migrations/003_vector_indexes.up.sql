CREATE INDEX IF NOT EXISTS idx_vector_records_tenant_source
  ON vector_records (tenant_id, source_table, source_id);
