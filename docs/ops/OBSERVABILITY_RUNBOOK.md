# One Brain Ops Runbook — Observability

## Scope
Operational checks for:
- projection queue health
- continuation retrieval quality signals
- failure/lag investigation

## 1) Queue health snapshot

```bash
psql "$DATABASE_URL" -c "
SELECT status, COUNT(*) AS count
FROM projection_jobs
GROUP BY status
ORDER BY status;"
```

## 2) Oldest pending/failed age

```bash
psql "$DATABASE_URL" -c "
SELECT
  CASE
    WHEN MIN(created_at) IS NULL THEN NULL
    ELSE (EXTRACT(EPOCH FROM (now() - MIN(created_at))) * 1000)::int
  END AS oldest_pending_age_ms
FROM projection_jobs
WHERE status IN ('pending','failed');"
```

## 3) Recent failed jobs

```bash
psql "$DATABASE_URL" -c "
SELECT id, tenant_id, event_id, attempt_count, last_error, updated_at
FROM projection_jobs
WHERE status='failed'
ORDER BY updated_at DESC
LIMIT 20;"
```

## 4) Projection freshness lag (evidence state)

```bash
psql "$DATABASE_URL" -c "
SELECT
  ev.id AS event_id,
  ev.tenant_id,
  (EXTRACT(EPOCH FROM (es.updated_at - ev.created_at)) * 1000)::int AS lag_ms,
  ev.created_at,
  es.updated_at
FROM event_log ev
JOIN evidence_state es ON es.tenant_id = ev.tenant_id AND es.event_id = ev.id
ORDER BY ev.created_at DESC
LIMIT 20;"
```

## 5) Continuation quality quick check

```bash
pnpm --filter @one-brain/eval-harness test
pnpm --filter @one-brain/eval-harness m3:eval
```

Inspect:
- `eval_harness/artifacts/latest/summary.json`
- `eval_harness/artifacts/latest/go_no_go.md`

## 6) Policy trace presence for continuation tools

```bash
psql "$DATABASE_URL" -c "
SELECT input_json->>'tool' AS tool, COUNT(*) AS count
FROM packet_traces
WHERE input_json->>'tool' IN ('brain.resume_state','brain.handoff_state','brain.state_diff','brain.evidence_trace')
GROUP BY 1
ORDER BY 1;"
```

## Alert guidance
- `failed > 0` for >10 minutes → investigate/replay
- `oldest_pending_age_ms > 60000` sustained → backlog risk
- continuity gate false in `go_no_go.md` → stop release
