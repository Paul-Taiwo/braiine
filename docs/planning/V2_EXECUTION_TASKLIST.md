# One Brain V2 — Execution Task List

Owner: Noema  
Mode: Active execution  
Update cadence: Every 5 minutes

---

## Chunk 1 — Capture Plane Completion ✅
- [x] 1.1 Add automatic `tool_call.start` capture in MCP dispatch path ✅
- [x] 1.2 Add automatic `tool_call.success` capture with latency/provenance ✅
- [x] 1.3 Add automatic `tool_call.failure` capture with normalized error payload ✅
- [x] 1.4 Add deterministic idempotency/correlation keys for lifecycle events ✅
- [x] 1.5 Add tests for start/success/failure lifecycle captures ✅
- [x] 1.6 Validate with package tests + integration checks ✅

## Chunk 2 — Projection Plane Hardening ✅
- [x] 2.1 Stabilize projection queue integration test behavior ✅
- [x] 2.2 Add queue health metrics helpers (pending/processing/failed/done) ✅
- [x] 2.3 Add retry/backoff tests for failed projection jobs ✅
- [x] 2.4 Add projection freshness lag measurement helper ✅
- [x] 2.5 Validate concurrency safety assumptions and add tests ✅
- [x] 2.6 Validate with package tests + integration checks ✅

## Chunk 3 — Continuation Plane (Real Retrieval) ✅
- [x] 3.1 Implement `resume_state` from working_state + commitments + recent events ✅
- [x] 3.2 Implement `handoff_state` with target actor aware summary ✅
- [x] 3.3 Implement `state_diff` between versions/event windows ✅
- [x] 3.4 Implement `evidence_trace` from event links + policy traces ✅
- [x] 3.5 Add profile modes (`standard`, `deep`, `handoff`, `audit`) ✅
- [x] 3.6 Add tests for payload correctness and scope filtering ✅

## Chunk 4 — Scope & Governance Hardening ✅
- [x] 4.1 Add scope isolation tests for individual/team/org/entity boundaries ✅
- [x] 4.2 Enforce ACL/policy checks across new retrieval paths ✅
- [x] 4.3 Add redaction + audit trail checks for retrieval outputs ✅
- [x] 4.4 Add retention/expiry handling tests where applicable ✅

## Chunk 5 — Continuity Quality Benchmarks ✅
- [x] 5.1 Add switch-client continuation scenario tests ✅
- [x] 5.2 Add resume completeness evaluation checks ✅
- [x] 5.3 Add missing-context incident detection checks ✅
- [x] 5.4 Add regression gates for continuity quality metrics ✅

## Chunk 6 — Ops Readiness ✅
- [x] 6.1 Add queue/retrieval observability notes and commands ✅
- [x] 6.2 Add recovery + replay runbook ✅
- [x] 6.3 Verify migration rollback path for new schema updates ✅
- [x] 6.4 Final validation pass and completion report ✅

---

## Completion Rule
A chunk is marked complete only when:
1) Code is committed
2) Tests are green
3) Completion update sent with evidence

Use ✅ at chunk-level and task-level only after validation evidence exists.
