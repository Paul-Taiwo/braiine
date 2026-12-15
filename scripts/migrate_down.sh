#!/usr/bin/env bash
set -euo pipefail

export DATABASE_URL="${DATABASE_URL:-postgresql://one_brain:one_brain@localhost:55432/one_brain}"

# Prisma migrations are not individually reversible, and the legacy infra/ down
# files would DROP tables Prisma now owns. The only safe "down" is a full reset
# of a disposable (dev/test) database.
if [[ "${NODE_ENV:-}" == "production" || "${ALLOW_DESTRUCTIVE_RESET:-}" != "1" ]]; then
  echo "migrate_down: refusing to reset. This drops ALL data. Set ALLOW_DESTRUCTIVE_RESET=1 (never in production)." >&2
  exit 1
fi

LOCK_DIR="${TMPDIR:-/tmp}/one_brain_schema_migrate.lockdir"
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  sleep 0.1
done
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

pnpm --filter @one-brain/db exec prisma migrate reset --force --skip-generate --skip-seed --schema=prisma/schema.prisma

echo "migrate_down: ok"
