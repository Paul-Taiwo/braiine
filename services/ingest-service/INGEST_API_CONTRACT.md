# Ingest Service API Contract (Milestone 1 Day 2)

Base URL: `http://localhost:8080`
Auth: `Authorization: Bearer <jwt>`

## Scopes
- write endpoints: `brain.write`
- read endpoint: `brain.read`

## POST /ingest/memory-events
Idempotent append into `memory_events` by `(tenant_id, idempotency_key)`.

Request body (`MemoryEventWriteSchema`):
```json
{
  "id": "evt-123",
  "tenantId": "tenant-1",
  "eventType": "note.created",
  "actorId": "user-1",
  "sourceType": "api",
  "sourceRef": "req-1",
  "payloadJson": {"text": "hello"},
  "idempotencyKey": "idem-abc"
}
```

Response:
- `201` when inserted first time
- `200` when duplicate retry (same idempotency key)

```json
{
  "ok": true,
  "id": "evt-123",
  "inserted": true
}
```

## GET /ingest/memory-events
Query append log for a tenant.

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
      "payloadJson": {"text": "hello"},
      "idempotencyKey": "idem-abc",
      "createdAt": "2026-03-05T03:00:00.000Z"
    }
  ]
}
```

## POST /ingest/facts
Upsert fact write model (`FactWriteSchema`). Returns `201` + `{ ok, id }`.

## POST /ingest/decisions
Upsert decision write model (`DecisionWriteSchema`). Returns `201` + `{ ok, id }`.

## POST /ingest/tasks
Upsert task write model (`TaskWriteSchema`). Returns `201` + `{ ok, id }`.

## Error shape
```json
{
  "error": "UNAUTHORIZED_SCOPE | TENANT_MISMATCH | BAD_REQUEST",
  "message": "..."
}
```
