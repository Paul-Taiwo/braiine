#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:=postgresql://one_brain:one_brain@localhost:55432/one_brain}"

LOCK_DIR="${TMPDIR:-/tmp}/one_brain_schema_migrate.lockdir"
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  sleep 0.1
done
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

pnpm --filter @one-brain/db exec prisma migrate deploy --schema=prisma/schema.prisma

# Converge the target DB to schema.prisma. Prisma migrations are the ground-truth
# chain; db push closes any residual gap (schema-only edits not yet in a migration)
# so the test DB always matches schema.prisma.
pnpm --filter @one-brain/db exec prisma db push --schema=prisma/schema.prisma --skip-generate --accept-data-loss

# Grandfather pre-pricing-v2 tenants: any tenant that has never been given a
# trial window (trial_ends_at IS NULL) and has no subscription starts a fresh
# 14-day trial. Idempotent — a set (even expired) trial_ends_at is never reset.
echo "UPDATE tenants SET trial_ends_at = now() + interval '14 days' WHERE trial_ends_at IS NULL AND id NOT IN (SELECT tenant_id FROM subscriptions);" \
  | pnpm --filter @one-brain/db exec prisma db execute --schema=prisma/schema.prisma --stdin

echo "migrate_up: ok"
