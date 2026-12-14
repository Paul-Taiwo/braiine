ALTER TABLE knowledge_folders ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE knowledge_folders ADD COLUMN IF NOT EXISTS source_commit_sha TEXT;
ALTER TABLE knowledge_folders ADD COLUMN IF NOT EXISTS imported_at TIMESTAMP(3);
