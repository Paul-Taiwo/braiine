-- CreateTable
CREATE TABLE "fact_possible_duplicates" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "fact_id" TEXT NOT NULL,
    "candidate_fact_id" TEXT NOT NULL,
    "fact_revision" INTEGER NOT NULL,
    "candidate_revision" INTEGER NOT NULL,
    "similarity" DOUBLE PRECISION NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "project_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "detected_at" TIMESTAMP(3) NOT NULL,
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,

    CONSTRAINT "fact_possible_duplicates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "fact_possible_duplicates_tenant_id_status_scope_type_scope__idx" ON "fact_possible_duplicates"("tenant_id", "status", "scope_type", "scope_id");

-- CreateIndex
CREATE INDEX "fact_possible_duplicates_tenant_id_candidate_fact_id_status_idx" ON "fact_possible_duplicates"("tenant_id", "candidate_fact_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "fact_possible_duplicates_tenant_id_fact_id_candidate_fact_i_key" ON "fact_possible_duplicates"("tenant_id", "fact_id", "candidate_fact_id");

-- AddForeignKey
ALTER TABLE "fact_possible_duplicates" ADD CONSTRAINT "fact_possible_duplicates_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
