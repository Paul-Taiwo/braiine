-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateIndex
CREATE INDEX "idx_artifacts_name_trgm" ON "artifacts" USING GIN ("name" gin_trgm_ops);
