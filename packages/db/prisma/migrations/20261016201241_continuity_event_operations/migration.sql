-- AlterTable
ALTER TABLE "event_log" ADD COLUMN     "kind" TEXT,
ADD COLUMN     "operation_key" TEXT;

-- AlterTable
ALTER TABLE "working_state_revisions" ADD COLUMN     "operation_key" TEXT;

-- CreateIndex
CREATE INDEX "idx_event_log_tenant_operation" ON "event_log"("tenant_id", "operation_key");

-- CreateIndex
CREATE INDEX "idx_working_state_revisions_tenant_operation" ON "working_state_revisions"("tenant_id", "operation_key");
