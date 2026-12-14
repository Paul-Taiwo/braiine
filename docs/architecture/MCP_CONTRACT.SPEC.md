# MCP_CONTRACT.SPEC

Last updated: 2026-03-05 (WAT)

## Design principles
- Small, stable, composable tool surface
- Policy enforced server-side (never trust caller scope)
- Budget-aware responses
- Citation-first outputs

## Tools (V1)

### 1) brain.context_packet
Generate minimal task-ready context.

Input:
```json
{
  "tenantId":"string",
  "actorId":"string",
  "task":"string",
  "scope":{"projectId":"string","channels":["notion","slack"]},
  "budget":{"maxTokens":1500,"mode":"balanced"}
}
```
Output:
```json
{
  "packetId":"string",
  "summary":"string",
  "facts":[{"id":"f1","text":"...","source":"notion","confidence":0.92}],
  "decisions":[{"id":"d1","text":"..."}],
  "tasks":[{"id":"t1","text":"...","status":"open"}],
  "citations":[{"id":"c1","ref":"source://..."}],
  "truncation":{"applied":true,"reason":"token_budget"}
}
```

### 2) brain.search
Hybrid search over scoped memory.

### 3) brain.get_timeline
Chronological context stream by target entity/project.

### 4) brain.upsert_fact
Create/update fact with provenance and validity windows.

### 5) brain.record_decision
Persist decision, rationale, owner, and source refs.

### 6) brain.record_task
Persist actionable task state.

### 7) brain.feedback
Relevance feedback for packet/ranking improvement.

## Resources (optional V1)
- `brain://tenant/{tenantId}/profile`
- `brain://project/{projectId}/state`

## Error model
- `UNAUTHORIZED_SCOPE`
- `TENANT_MISMATCH`
- `BUDGET_TOO_LOW`
- `POLICY_DENIED`
- `RATE_LIMITED`
- `TEMPORARY_UNAVAILABLE`

## Security requirements
- Tenant inferred from auth token; input tenantId validated against token claims
- ACL checked pre- and post-retrieval
- Redaction pipeline before response
- Full request/decision trace logged with audit IDs
