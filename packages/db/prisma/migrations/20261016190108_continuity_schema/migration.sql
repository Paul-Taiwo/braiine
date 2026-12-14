/*
  Warnings:

  - The primary key for the `commitments` table will be changed. If it partially fails, the table could be left without primary key constraint.

*/
-- AlterTable
ALTER TABLE "commitments" DROP CONSTRAINT "commitments_pkey",
ADD CONSTRAINT "commitments_pkey" PRIMARY KEY ("tenant_id", "id");

-- AlterTable
ALTER TABLE "conventions" ADD COLUMN     "archived_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "decisions" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "event_log" ADD COLUMN     "resource_id" TEXT,
ADD COLUMN     "resource_type" TEXT;

-- AlterTable
ALTER TABLE "memory_events" ADD COLUMN     "entity_id" TEXT,
ADD COLUMN     "project_id" TEXT,
ADD COLUMN     "projected_at" TIMESTAMP(3),
ADD COLUMN     "scope_id" TEXT,
ADD COLUMN     "scope_type" TEXT,
ADD COLUMN     "workflow_id" TEXT;

-- AlterTable
ALTER TABLE "projection_jobs" ADD COLUMN     "decision_projected_at" TIMESTAMP(3),
ADD COLUMN     "decision_projection_tracked" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "fact_projected_at" TIMESTAMP(3),
ADD COLUMN     "fact_projection_tracked" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "session_id" TEXT;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "fact_revisions" (
    "tenant_id" TEXT NOT NULL,
    "fact_id" TEXT NOT NULL,
    "capture_seq" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "value_json" JSONB NOT NULL,
    "confidence" DECIMAL(65,30),
    "source_ref" TEXT,
    "category" TEXT,
    "memory_tier" TEXT,
    "project_id" TEXT,
    "valid_from" TIMESTAMP(3),
    "valid_until" TIMESTAMP(3),
    "stale_at" TIMESTAMP(3),
    "supersedes_fact_id" TEXT,
    "linked_fact_id" TEXT,
    "link_kind" TEXT,
    "stored_by" TEXT,
    "session_ref" TEXT,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "agent_id" TEXT,
    "captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capture_kind" TEXT NOT NULL DEFAULT 'write',

    CONSTRAINT "fact_revisions_pkey" PRIMARY KEY ("tenant_id","fact_id","capture_seq")
);

-- CreateTable
CREATE TABLE "fact_write_locks" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fact_write_locks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decision_revisions" (
    "tenant_id" TEXT NOT NULL,
    "decision_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "rationale" TEXT,
    "owner_id" TEXT,
    "status" TEXT NOT NULL,
    "archived_from_status" TEXT,
    "source_ref" TEXT,
    "project_id" TEXT,
    "stored_by" TEXT,
    "session_ref" TEXT,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capture_kind" TEXT NOT NULL DEFAULT 'write',

    CONSTRAINT "decision_revisions_pkey" PRIMARY KEY ("tenant_id","decision_id","revision")
);

-- CreateTable
CREATE TABLE "task_revisions" (
    "tenant_id" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "capture_seq" INTEGER NOT NULL,
    "task_revision" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "assignee_id" TEXT,
    "status" TEXT NOT NULL,
    "archived_from_status" TEXT,
    "due_at" TIMESTAMP(3),
    "source_ref" TEXT,
    "project_id" TEXT,
    "stored_by" TEXT,
    "session_ref" TEXT,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capture_kind" TEXT NOT NULL DEFAULT 'write',

    CONSTRAINT "task_revisions_pkey" PRIMARY KEY ("tenant_id","task_id","capture_seq")
);

-- CreateTable
CREATE TABLE "task_operations" (
    "tenant_id" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_operations_pkey" PRIMARY KEY ("tenant_id","operation_key")
);

-- CreateTable
CREATE TABLE "working_state_revisions" (
    "tenant_id" TEXT NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "state_key" TEXT NOT NULL,
    "version" BIGINT NOT NULL,
    "source_event_id" TEXT,
    "captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capture_kind" TEXT NOT NULL DEFAULT 'write',

    CONSTRAINT "working_state_revisions_pkey" PRIMARY KEY ("tenant_id","scope_type","scope_id","state_key","version")
);

-- CreateIndex
CREATE INDEX "idx_fact_revisions_tenant_captured" ON "fact_revisions"("tenant_id", "captured_at" DESC);

-- CreateIndex
CREATE INDEX "idx_fact_write_locks_tenant" ON "fact_write_locks"("tenant_id");

-- CreateIndex
CREATE INDEX "idx_decision_revisions_tenant_captured" ON "decision_revisions"("tenant_id", "captured_at" DESC);

-- CreateIndex
CREATE INDEX "idx_task_revisions_tenant_captured" ON "task_revisions"("tenant_id", "captured_at" DESC);

-- CreateIndex
CREATE INDEX "idx_task_operations_tenant_task" ON "task_operations"("tenant_id", "task_id");

-- CreateIndex
CREATE INDEX "idx_conventions_tenant_archived" ON "conventions"("tenant_id", "archived_at");

-- CreateIndex
CREATE INDEX "idx_event_log_tenant_resource" ON "event_log"("tenant_id", "resource_type", "resource_id");

-- CreateIndex
CREATE INDEX "idx_refresh_tokens_session" ON "refresh_tokens"("session_id");

-- AddForeignKey
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_tenant_id_fact_id_fkey" FOREIGN KEY ("tenant_id", "fact_id") REFERENCES "facts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fact_write_locks" ADD CONSTRAINT "fact_write_locks_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decision_revisions" ADD CONSTRAINT "decision_revisions_tenant_id_decision_id_fkey" FOREIGN KEY ("tenant_id", "decision_id") REFERENCES "decisions"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_revisions" ADD CONSTRAINT "task_revisions_tenant_id_task_id_fkey" FOREIGN KEY ("tenant_id", "task_id") REFERENCES "tasks"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_operations" ADD CONSTRAINT "task_operations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "working_state_revisions" ADD CONSTRAINT "working_state_revisions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
