-- CreateTable
CREATE TABLE "connections" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "credentials_encrypted" TEXT NOT NULL,
    "external_workspace_id" TEXT,
    "external_workspace_name" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_roots" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "root_type" TEXT NOT NULL,
    "extract_facts" BOOLEAN NOT NULL DEFAULT false,
    "folder_id" TEXT,
    "last_synced_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_roots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_runs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "sync_root_id" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "created_count" INTEGER NOT NULL DEFAULT 0,
    "updated_count" INTEGER NOT NULL DEFAULT 0,
    "deleted_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "synced_documents" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "sync_root_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "external_revision" TEXT NOT NULL,
    "external_url" TEXT,
    "artifact_id" TEXT NOT NULL,
    "synced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "synced_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_connections_tenant_kind" ON "connections"("tenant_id", "kind");

-- CreateIndex
CREATE INDEX "idx_connections_kind_workspace" ON "connections"("kind", "external_workspace_id");

-- CreateIndex
CREATE INDEX "idx_sync_roots_tenant" ON "sync_roots"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sync_roots_connection_external" ON "sync_roots"("connection_id", "external_id");

-- CreateIndex
CREATE INDEX "idx_sync_runs_tenant_connection" ON "sync_runs"("tenant_id", "connection_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "idx_synced_documents_tenant_external" ON "synced_documents"("tenant_id", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_synced_documents_root_external" ON "synced_documents"("sync_root_id", "external_id");

-- AddForeignKey
ALTER TABLE "connections" ADD CONSTRAINT "connections_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_roots" ADD CONSTRAINT "sync_roots_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_roots" ADD CONSTRAINT "sync_roots_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_sync_root_id_fkey" FOREIGN KEY ("sync_root_id") REFERENCES "sync_roots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "synced_documents" ADD CONSTRAINT "synced_documents_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "synced_documents" ADD CONSTRAINT "synced_documents_sync_root_id_fkey" FOREIGN KEY ("sync_root_id") REFERENCES "sync_roots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
