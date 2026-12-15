#!/usr/bin/env bash
set -euo pipefail

export DATABASE_URL="${DATABASE_URL:-postgresql://one_brain:one_brain@localhost:55432/one_brain}"

# The root test command prepares one schema for its sequential workspace suite.
# Individual package tests still run this script normally when launched alone.
if [[ "${ONE_BRAIN_TEST_SCHEMA_PREPARED:-}" == "1" ]]; then
  echo "migrate_up: prepared by root test run"
  exit 0
fi

LOCK_DIR="${TMPDIR:-/tmp}/one_brain_schema_migrate.lockdir"
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  sleep 0.1
done
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

pnpm --filter @one-brain/db exec prisma migrate deploy --schema=prisma/schema.prisma

# Grandfather pre-pricing-v2 tenants: any tenant that has never been given a
# trial window (trial_ends_at IS NULL) and has no subscription starts a fresh
# 14-day trial. Idempotent — a set (even expired) trial_ends_at is never reset.
echo "UPDATE tenants SET trial_ends_at = now() + interval '14 days' WHERE trial_ends_at IS NULL AND id NOT IN (SELECT tenant_id FROM subscriptions);" \
  | pnpm --filter @one-brain/db exec prisma db execute --schema=prisma/schema.prisma --stdin

echo "migrate_up: ok"
