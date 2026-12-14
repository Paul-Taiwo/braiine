-- DropForeignKey
ALTER TABLE "task_revisions" DROP CONSTRAINT "task_revisions_tenant_id_task_id_fkey";

-- AddForeignKey
ALTER TABLE "task_revisions" ADD CONSTRAINT "task_revisions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
