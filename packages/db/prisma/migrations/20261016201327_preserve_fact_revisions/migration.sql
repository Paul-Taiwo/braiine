-- DropForeignKey
ALTER TABLE "fact_revisions" DROP CONSTRAINT "fact_revisions_tenant_id_fact_id_fkey";

-- AddForeignKey
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
