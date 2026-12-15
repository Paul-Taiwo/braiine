-- AlterTable
ALTER TABLE "conventions" ADD COLUMN     "commit_order" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "tenants" ADD COLUMN     "convention_write_order" BIGINT NOT NULL DEFAULT 0;
