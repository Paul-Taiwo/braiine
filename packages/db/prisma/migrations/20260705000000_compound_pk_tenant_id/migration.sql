-- Fact/Decision/Task ids are tenant-local names, not global identifiers.
-- Make the primary key (tenant_id, id) so the same id can coexist across tenants
-- and a write can never target another tenant's row.
ALTER TABLE "decisions" DROP CONSTRAINT "decisions_pkey",
ADD CONSTRAINT "decisions_pkey" PRIMARY KEY ("tenant_id", "id");

ALTER TABLE "facts" DROP CONSTRAINT "facts_pkey",
ADD CONSTRAINT "facts_pkey" PRIMARY KEY ("tenant_id", "id");

ALTER TABLE "tasks" DROP CONSTRAINT "tasks_pkey",
ADD CONSTRAINT "tasks_pkey" PRIMARY KEY ("tenant_id", "id");
