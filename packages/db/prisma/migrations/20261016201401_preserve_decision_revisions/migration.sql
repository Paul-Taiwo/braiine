-- DropForeignKey
ALTER TABLE "decision_revisions" DROP CONSTRAINT "decision_revisions_tenant_id_decision_id_fkey";

-- AddForeignKey
ALTER TABLE "decision_revisions" ADD CONSTRAINT "decision_revisions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
