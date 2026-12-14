# One Brain Ops Runbook — Recovery & Replay

## Incident classes
1. Projection job failed
2. Queue backlog/lag
3. Bad payload caused repeated failures
4. Partial projection success needing replay

## A) Failed projection job recovery

### Step A1 — Inspect failed job
```bash
psql "$DATABASE_URL" -c "
SELECT id, tenant_id, event_id, attempt_count, last_error, available_at, updated_at
FROM projection_jobs
WHERE status='failed'
ORDER BY updated_at DESC
LIMIT 20;"
```

### Step A2 — Fix root cause
- bad payload? patch source event payload
- schema mismatch? run migration/update code
- transient DB issue? restore connectivity

### Step A3 — Requeue safely
```bash
psql "$DATABASE_URL" -c "
UPDATE projection_jobs
SET status='pending',
    last_error=NULL,
    available_at=now(),
    updated_at=now()
WHERE id='<job-id>';"
```

### Step A4 — Process queue
```bash
node -e "import('@one-brain/ingest-service').then(m=>m.processConsolidationQueue({maxJobs:50}).then(console.log))"
```

### Step A5 — Verify done
```bash
psql "$DATABASE_URL" -c "
SELECT status, attempt_count, updated_at
FROM projection_jobs
WHERE id='<job-id>';"
```

---

## B) Backlog recovery

### Step B1 — Measure backlog
```bash
psql "$DATABASE_URL" -c "
SELECT status, COUNT(*) FROM projection_jobs GROUP BY status;"
```

### Step B2 — Drain in batches
```bash
for i in {1..10}; do
  node -e "import('@one-brain/ingest-service').then(m=>m.processConsolidationQueue({maxJobs:200}).then(console.log))"
  sleep 1
done
```

### Step B3 — Confirm freshness
Use `docs/ops/OBSERVABILITY_RUNBOOK.md` freshness query.

---

## C) Replay boundaries (safety)
- Replay is safe because projection jobs are keyed by `(tenant_id, event_id)` and event ingestion uses idempotency keys.
- Never mass-delete `event_log` for recovery.
- Prefer requeueing `projection_jobs` over rewriting historical events.

---

## D) Verification checklist after recovery
- [ ] `failed` queue count is 0 (or known + acknowledged)
- [ ] no runaway retries (`attempt_count` growth stopped)
- [ ] continuation tool tests pass
- [ ] eval harness continuity gate passes
