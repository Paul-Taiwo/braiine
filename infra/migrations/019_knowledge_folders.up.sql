CREATE TABLE IF NOT EXISTS knowledge_folders (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  name        TEXT NOT NULL,
  description TEXT,
  folder_kind TEXT NOT NULL DEFAULT 'docs',
  parent_id   TEXT REFERENCES knowledge_folders(id) ON DELETE CASCADE,
  scope_type  TEXT NOT NULL DEFAULT 'individual',
  scope_id    TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_folders_tenant
  ON knowledge_folders (tenant_id, folder_kind, scope_type, scope_id);

CREATE INDEX IF NOT EXISTS idx_knowledge_folders_parent
  ON knowledge_folders (parent_id);

ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS folder_id TEXT REFERENCES knowledge_folders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_artifacts_folder ON artifacts (folder_id);
