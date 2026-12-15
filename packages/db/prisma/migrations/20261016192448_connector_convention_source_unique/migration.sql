/*
  Warnings:

  - A unique constraint covering the columns `[tenant_id,scope_type,scope_id,key,source]` on the table `conventions` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "conventions_tenant_id_scope_type_scope_id_key_key";

-- CreateIndex
CREATE UNIQUE INDEX "conventions_tenant_id_scope_type_scope_id_key_source_key" ON "conventions"("tenant_id", "scope_type", "scope_id", "key", "source");
