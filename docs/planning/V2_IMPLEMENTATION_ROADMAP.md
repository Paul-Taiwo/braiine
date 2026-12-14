# V2 Implementation Roadmap

## Phase 1 — Foundation (Capture + Contracts)

### Deliverables
- Add V2 contracts in `packages/contracts`
  - `resume_state`, `handoff_state`, `state_diff`, `evidence_trace`, `capture_event`
- Keep backward compatibility with existing MCP tools.
- Add event envelope standard (idempotency + scope metadata + provenance refs).

### Exit criteria
- New contracts compile and pass tests.
- Existing clients continue to work.

## Phase 2 — Event-Sourced Core + Projections

### Deliverables
- Add append-only event log tables + indexes.
- Add projection workers for working state and evidence links.
- Introduce async queue path for heavy processing.

### Exit criteria
- Event ingestion p95 <= 80ms.
- Projection freshness lag <= 5s under normal load.

## Phase 3 — Continuity Retrieval

### Deliverables
- Implement `resume_state` and `handoff_state` retrieval engine.
- Add profile modes: standard/deep/handoff/audit.
- Add scope-aware ranking and conflict resolution.

### Exit criteria
- `resume_state` standard p95 <= 800ms.
- Switch-client continuation tests pass.

## Phase 4 — Universal Conventions + Business Memory

### Deliverables
- Add conventions memory (org/team/individual process conventions).
- Add commitment/open-loop tracking across business workflows.
- Add entity scopes (customer/project/case/workflow).

### Exit criteria
- Team/business simulation tests pass with no manual re-brief.

## Phase 5 — Hardening + Governance

### Deliverables
- PII policy enforcement, retention, audit trails.
- performance tuning (cache/index/queue backpressure).
- regression gates for continuity quality.

### Exit criteria
- SLO and quality gates green for 2 consecutive benchmark runs.

## Risk Controls

- Compatibility risk -> keep current tools stable while introducing V2 tools.
- Latency risk -> async heavy processing + projections + cache.
- Quality risk -> measure resume completeness + missing context incidents.
