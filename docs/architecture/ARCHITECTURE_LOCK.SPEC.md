# ARCHITECTURE_LOCK.SPEC

Last updated: 2026-03-05 (WAT)
Status: LOCKED for V1

## Purpose
Freeze core architecture decisions to avoid scope drift and enable execution.

---

## Decision 1 — Vector backend
**Locked choice:** `pgvector` on Postgres for V1.

### Why
- Single data plane for faster delivery
- Lower ops complexity in early stage
- Better transactional consistency with relational truth model

### Migration trigger to managed vector DB
Move when any of the below persist:
- sustained p95 retrieval latency above SLO despite tuning
- memory corpus exceeds practical Postgres/vector performance envelope
- multi-tenant concurrency bottlenecks block roadmap
- ops burden materially slows feature delivery

### V1 implementation rule
Use a retrieval adapter interface so vector backend can be swapped without API/contract break.

---

## Decision 2 — Auth claims model
**Locked choice:** JWT/OIDC with strict minimal claims + server-side policy enforcement.

### Required claims
- `sub` (principal id)
- `tenant_id` (single active tenant)
- `roles` (owner/admin/member/agent)
- `scopes` (tool/action permissions)
- `exp`, `iat`, `jti`

### Enforcement rules
- Tenant context must match token claim on every request.
- Deny by default on missing scopes/roles.
- Never trust client-provided role/tenant from payload.
- Apply ACL pre-filter + post-filter before response return.
- Emit policy decision traces for audit.

---

## Decision 3 — First 3 pilot B2B workflows
**Locked pilot workflows:**
1. Sales + Account Intelligence Copilot
2. Recruiting / Hiring Intelligence
3. Customer Success / Renewal Memory

### Why these 3
- Clear business ROI and buying intent
- Frequent repeat context pain across teams/tools
- Strong fit for "one brain" differentiation

### Explicitly out of V1 pilot scope
- Engineering incident-memory workflow as primary pilot track
(keep as secondary candidate after GTM signal)

---

## V1 guardrails (still enforced)
- Zero cross-tenant leakage tolerance
- PII violation tolerance = zero
- Context packets must be budgeted and citation-backed
- No autonomous memory mutation without policy gate

---

## Immediate next execution step
Proceed with implementation planning and task breakdown using:
- `V1_PRD.SPEC.md`
- `MCP_CONTRACT.SPEC.md`
- `DATA_MODEL.SPEC.md`
- `EXECUTION_PLAN_V1.SPEC.md`
- this `ARCHITECTURE_LOCK.SPEC.md`
