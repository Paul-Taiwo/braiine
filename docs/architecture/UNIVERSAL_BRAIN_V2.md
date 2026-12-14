# Universal Brain V2 (Individuals, Teams, Businesses)

## Goal

One Brain becomes a **continuity operating layer** where switching AI clients/systems feels seamless.

This must work for:
- personal workflows (individual)
- cross-role execution (team)
- policy/compliance/process-heavy operations (business)

## Product Principle

Do not rely on users/agents to manually "remember to store memory".

Use a hybrid model:
1. **Automatic capture** (default)
2. **Explicit semantic commits** (for decisions/commitments/handoffs)

## Current State (from codebase)

- MCP tools support summary-oriented retrieval (`brain.context_packet`, `brain.search`, `brain.get_timeline`)
- ingestion projects events into facts/decisions/tasks and vector records
- strict tenant/scope policy is already implemented

Gap: continuity is still mostly summary and does not reconstruct rich working state.

## V2 Architecture (5 Planes)

### 1) Capture Plane

- Capture every tool execution + context metadata as append-only events.
- Event envelope:
  - tenant, actor, scope namespace (individual/team/org)
  - source client/system
  - operation type
  - input/output hash + lightweight payload references
  - timestamps, latency, status

### 2) Memory Plane

Typed memory stores:
- episodic (what happened)
- semantic (facts/constraints/preferences)
- procedural (how to operate / SOP)
- decision (why + alternatives + owner)
- commitment (promises/SLAs/deadlines)
- artifact (docs/files/threads/tickets/contracts)

### 3) Consolidation Plane

Background compiler:
- extract candidates from event stream
- dedupe/conflict-resolution/supersession
- confidence scoring
- provenance linking
- projection refresh for hot reads

### 4) Continuation Plane

New first-class tools:
- `brain.resume_state`
- `brain.handoff_state`
- `brain.state_diff`
- `brain.evidence_trace`
- `brain.get_conventions` (generic conventions: not just coding)

### 5) Governance Plane

- ACL by scope namespace
- PII policies/redaction
- retention policies
- auditability/provenance on every durable memory item

## Universal Scope Model

- tenant
  - individual scope (private)
  - team scope (shared)
  - org scope (global)
  - entity scope (customer/project/case/workflow)

All memories and events bind to one or more scopes.

## Canonical Retrieval Profiles

- `resume.standard` — quick operational continuity
- `resume.deep` — rich context + provenance
- `handoff` — minimal complete state for transfer
- `audit` — evidence-forward trace retrieval

## Acceptance Criteria

A client switch (e.g., Cursor -> Claude) should continue work with:
- no repeated project brief
- active goals, blockers, decisions, open loops present
- conventions and constraints auto-applied
- evidence on demand

Equivalent criteria for team/business handoffs across roles.
