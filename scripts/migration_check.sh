#!/usr/bin/env bash
set -euo pipefail

export DATABASE_URL="${DATABASE_URL:-postgresql://one_brain:one_brain@localhost:55432/one_brain}"

# Prisma is the single source of truth. Apply the chain, then assert the ledger
# has no pending/failed migrations. `migrate status` exits non-zero on drift,
# so this doubles as the drift gate without needing a psql client.
bash scripts/migrate_up.sh
pnpm --filter @one-brain/db exec prisma migrate status --schema=prisma/schema.prisma

echo "migration_check: ok"
