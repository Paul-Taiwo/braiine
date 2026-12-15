# Ingest Service API Contract (Milestone 1 Day 2)

Base URL: `http://localhost:8080`
Auth: `Authorization: Bearer <jwt>`

## Scopes
- write endpoints: `brain.write`
- read endpoint: `brain.read`
- The authenticated subject is the actor for HTTP writes. A missing write scope defaults to `{ "scopeType": "individual", "scopeId": "<JWT sub>" }`. An individual scope must belong to that subject; an org scope requires current owner/admin membership. Current workspace membership overrides stale JWT roles.

## POST /ingest/memory-events
Idempotent append into `memory_events` by `(tenant_id, idempotency_key)`.

Request body (`MemoryEventWriteSchema`):
```json
{
  "id": "evt-123",
  "tenantId": "tenant-1",
  "eventType": "note.created",
  "actorId": "user-1",
  "scope": {"scopeType": "individual", "scopeId": "user-1"},
  "sourceType": "api",
  "sourceRef": "req-1",
  "payloadJson": {"text": "hello"},
  "idempotencyKey": "idem-abc"
}
```

Response:
- `201` when inserted first time
- `200` when duplicate retry (same idempotency key)
- `409 VERSION_CONFLICT` when a task event lacks the current `payloadJson.expectedRevision` or is stale
- `409 PROJECTION_UNCERTAIN` when a fact/decision event has no completion marker and either its target row exists or the legacy event has no persisted scope; reconcile the row and scope before retrying
- `409 IDEMPOTENCY_CONFLICT` when the same key belongs to another actor or scope

Task events use `payloadJson.expectedRevision` for updates. A duplicate request uses the original stored payload and scope. Fact/decision events that were stored but never projected can be retried if their target row is still absent **and the stored event has a persisted scope**. The actor is taken from the JWT, not from the request body.

Queued `event_log` decision updates also require `payloadJson.expectedRevision` matching the current decision revision. Their decision row, search vector, and per-event projection receipt commit together. A stale revision fails with `VERSION_CONFLICT`; a legacy job with an ambiguous prior projection fails with `PROJECTION_UNCERTAIN`.

```json
{
  "ok": true,
  "id": "evt-123",
  "inserted": true
}
```

## GET /ingest/memory-events
Query append log for a tenant. Results include org events and the authenticated actor's own individual events; other actors' individual events are excluded.

Query params (`MemoryEventQuerySchema`):
- `tenantId` (required)
- `eventType` (optional)
- `limit` (optional, default 50, max 200)
- `before` (optional ISO datetime)

Response:
```json
{
  "ok": true,
  "events": [
    {
      "id": "evt-123",
      "tenantId": "tenant-1",
      "eventType": "note.created",
      "actorId": "user-1",
      "sourceType": "api",
      "sourceRef": "req-1",
      "scope": {"scopeType": "individual", "scopeId": "user-1"},
      "payloadJson": {"text": "hello"},
      "idempotencyKey": "idem-abc",
      "createdAt": "2026-03-05T03:00:00.000Z",
      "projectedAt": "2026-03-05T03:00:00.100Z"
    }
  ]
}
```

## POST /ingest/facts
Upsert fact write model (`FactWriteSchema`). Scope defaults to the authenticated actor's individual scope. Returns `201` + `{ ok, id }`.

## POST /ingest/decisions
Upsert decision write model (`DecisionWriteSchema`). Scope defaults to the authenticated actor's individual scope. Returns `201` + `{ ok, id }`.

## POST /ingest/tasks
Create a task with `TaskWriteSchema`, omitting `expectedRevision` or setting it to `0`. To update an existing task, pass its current `expectedRevision`; an omitted or stale revision returns `409 VERSION_CONFLICT`. The response is `201` + `{ ok, id, alreadyApplied, revision? }`. Retry the same payload and `operationId` after an uncertain reply; a committed retry returns `alreadyApplied: true` without changing the task. Reusing an `operationId` for different content returns `409 IDEMPOTENCY_CONFLICT`.

## Error shape
```json
{
  "error": "UNAUTHORIZED_SCOPE | TENANT_MISMATCH | VALIDATION_ERROR | VERSION_CONFLICT | IDEMPOTENCY_CONFLICT",
  "message": "..."
}
```
