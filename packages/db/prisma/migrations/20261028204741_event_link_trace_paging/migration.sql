-- CreateIndex
CREATE INDEX "idx_event_links_tenant_target_created" ON "event_links"("tenant_id", "target_ref", "created_at" DESC, "id" DESC);
