# V2 Performance, Speed, and Reliability Requirements

## Why this doc

Continuity only matters if retrieval and handoff are fast enough to be used by default.

## SLOs

### Write path
- Event append p95 <= 80ms
- Event append p99 <= 150ms
- No synchronous embedding on write path for default mode

### Read path
- `brain.resume_state` standard p95 <= 800ms
- `brain.resume_state` deep p95 <= 1800ms
- `brain.handoff_state` p95 <= 1200ms
- `brain.evidence_trace` p95 <= 900ms

### Availability
- MCP tool availability >= 99.9%
- ingestion queue durability: at-least-once semantics with idempotent processors

## Performance Architecture Decisions

1. **Event-sourced append log** as source of truth.
2. **Async consolidation** for heavy work (embedding, conflict resolution).
3. **Materialized projections** for hot retrieval.
4. **Cache strategy**:
   - per-scope resume cache (short TTL)
   - event-driven invalidation on new writes
5. **Batch embedding** and backpressure controls.

## Data/Indexing Requirements

- partition event log by tenant + time window
- index on `(tenant_id, scope_id, created_at desc)`
- pgvector indexes tuned for top-k retrieval
- GIN indexes on JSONB fields queried frequently

## Runtime Controls

- strict stage timeouts (capture, retrieval, enrich)
- circuit breakers for slow dependencies
- degraded mode returns minimal continuity state instead of failing hard

## Observability

Track continuously:
- tool latency percentiles
- queue lag
- projection freshness lag
- cache hit ratio
- resume completeness score
- missing-critical-context incidents

## Performance Test Gates

- synthetic load test in CI for key tools
- fail build if p95 regresses >10%
- weekly benchmark snapshots (latency + completeness)
