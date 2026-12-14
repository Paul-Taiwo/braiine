ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS path TEXT;
CREATE INDEX IF NOT EXISTS idx_artifacts_folder_path ON artifacts (folder_id, path);
