-- CreateTable
CREATE TABLE "hook_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "personal_tenant_id" TEXT,
    "token_prefix" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "last_used_ip" TEXT,
    "last_used_ua" TEXT,
    "call_count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "hook_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "hook_tokens_token_prefix_key" ON "hook_tokens"("token_prefix");

-- CreateIndex
CREATE UNIQUE INDEX "hook_tokens_token_hash_key" ON "hook_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "idx_hook_tokens_user_tenant_active" ON "hook_tokens"("user_id", "tenant_id", "revoked_at");

-- CreateIndex
CREATE UNIQUE INDEX "uniq_hook_tokens_user_tenant_host" ON "hook_tokens"("user_id", "tenant_id", "host");

-- AddForeignKey
ALTER TABLE "hook_tokens" ADD CONSTRAINT "hook_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hook_tokens" ADD CONSTRAINT "hook_tokens_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
