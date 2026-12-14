#!/usr/bin/env bash
set -euo pipefail

audit_container="one-brain-statement-audit-$$"
docker run --rm -d --name "$audit_container" -e POSTGRES_USER=one_brain \
  -e POSTGRES_PASSWORD=one_brain -e POSTGRES_DB=one_brain_audit \
  -p 127.0.0.1::5432 pgvector/pgvector:pg16 \
  -c log_statement=mod -c "log_line_prefix=%m [%p] [%a] " >/dev/null
trap 'docker rm -f "$audit_container" >/dev/null 2>&1 || true' EXIT

for attempt in {1..50}; do
  if docker exec "$audit_container" pg_isready -U one_brain -d one_brain_audit >/dev/null 2>&1; then break; fi
  sleep 0.2
done
sleep 0.5

audit_port="$(docker port "$audit_container" 5432/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
export DATABASE_URL="postgresql://one_brain:one_brain@127.0.0.1:${audit_port}/one_brain_audit"
export JWT_SECRET=dev-secret
export CONTINUITY_SQL_AUDIT_CONTAINER="$audit_container"
pnpm --filter @one-brain/db exec prisma migrate deploy --schema=prisma/schema.prisma
pnpm exec vitest run eval_harness/src/continuity_statement_log.test.ts
