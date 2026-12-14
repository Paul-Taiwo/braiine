/*
  Warnings:

  - A unique constraint covering the columns `[tenant_id,source_table,source_id]` on the table `vector_records` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "idx_vector_records_tenant_source";

-- CreateTable
CREATE TABLE "continuity_operations" (
    "tenant_id" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "principal_type" TEXT NOT NULL,
    "principal_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "result_json" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "continuity_operations_pkey" PRIMARY KEY ("tenant_id","operation_key")
);

-- CreateTable
CREATE TABLE "continuity_outbox" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "queue_name" TEXT NOT NULL,
    "job_key" TEXT NOT NULL,
    "payload_json" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "continuity_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "convention_revisions" (
    "tenant_id" TEXT NOT NULL,
    "convention_id" TEXT NOT NULL,
    "capture_seq" INTEGER NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "project_id" TEXT,
    "workflow_id" TEXT,
    "entity_id" TEXT,
    "category" TEXT,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "archived_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capture_kind" TEXT NOT NULL DEFAULT 'write',

    CONSTRAINT "convention_revisions_pkey" PRIMARY KEY ("tenant_id","convention_id","capture_seq")
);

-- CreateIndex
CREATE INDEX "idx_continuity_operations_target" ON "continuity_operations"("tenant_id", "target_type", "target_id");

-- CreateIndex
CREATE INDEX "idx_continuity_outbox_ready" ON "continuity_outbox"("status", "available_at");

-- CreateIndex
CREATE UNIQUE INDEX "continuity_outbox_tenant_id_queue_name_job_key_key" ON "continuity_outbox"("tenant_id", "queue_name", "job_key");

-- CreateIndex
CREATE INDEX "idx_convention_revisions_tenant_captured" ON "convention_revisions"("tenant_id", "captured_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "idx_vector_records_tenant_source" ON "vector_records"("tenant_id", "source_table", "source_id");

-- AddForeignKey
ALTER TABLE "continuity_operations" ADD CONSTRAINT "continuity_operations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "continuity_outbox" ADD CONSTRAINT "continuity_outbox_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convention_revisions" ADD CONSTRAINT "convention_revisions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
