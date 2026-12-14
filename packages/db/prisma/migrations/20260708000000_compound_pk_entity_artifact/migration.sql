-- Entity/Artifact ids are tenant-local names, like facts/decisions/tasks. Make the
-- primary key (tenant_id, id) so the same id can coexist across tenants and a write
-- can never target another tenant's row.
ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_pkey",
ADD CONSTRAINT "artifacts_pkey" PRIMARY KEY ("tenant_id", "id");

ALTER TABLE "entities" DROP CONSTRAINT "entities_pkey",
ADD CONSTRAINT "entities_pkey" PRIMARY KEY ("tenant_id", "id");
