# V2 Code Change Plan (Mapped to Current Codebase)

## 1) `packages/contracts`

### File
- `packages/contracts/src/index.ts`

### Changes
- Extend `McpToolNameSchema` with V2 tools:
  - `brain.resume_state`
  - `brain.handoff_state`
  - `brain.state_diff`
  - `brain.evidence_trace`
  - `brain.capture_event`
  - `brain.get_conventions`
- Add input/output schemas for each tool.
- Add shared scope schema:
  - `scopeType`: `individual | team | org | entity`
  - `scopeId`
  - optional `projectId`, `workflowId`, `entityId`

## 2) `services/mcp-server`

### Files
- `services/mcp-server/src/index.ts`
- `services/mcp-server/src/stdio.ts`

### Changes
- Add dispatch handlers for V2 tools.
- Keep alias-safe tool names in stdio output and canonical mapping in input.
- Add automatic capture hooks around `tools/call` execution:
  - start event
  - success/failure event
  - latency + provenance metadata

## 3) `services/ingest-service`

### Files
- `services/ingest-service/src/db.ts`
- `services/ingest-service/src/index.ts`
- new: `services/ingest-service/src/consolidator.ts`

### Changes
- Add append-only event log writer APIs.
- Add projection updaters for:
  - working state
  - evidence links
  - open loops/commitments
- Move heavy operations (embedding/consolidation) to async queue workers.

## 4) `services/memory-core`

### File
- `services/memory-core/src/index.ts`

### Changes
- Add retrieval APIs:
  - `buildResumeState`
  - `buildHandoffState`
  - `fetchStateDiff`
  - `fetchEvidenceTrace`
- Introduce profile-based retrieval/ranking.

## 5) `services/context-compiler`

### File
- `services/context-compiler/src/index.ts`

### Changes
- Keep current `context_packet` for backward compatibility.
- Add V2 state assembly helpers shared with MCP handlers.
- Separate summary generation from continuity-state generation.

## 6) Database migrations

### Additions
- `event_log` (append-only)
- `event_links`
- `working_state`
- `conventions`
- `commitments`

### Performance constraints
- partition event log by tenant/time
- required indexes for p95 latency SLOs

## 7) Testing

### Extend tests in:
- `services/mcp-server/src/index.test.ts`
- `services/mcp-server/src/stdio.test.ts`
- `services/memory-core/src/index.test.ts`
- integration tests under `tests/integration`

### New test themes
- cross-client continuation
- scope isolation and ACL correctness
- degraded-mode latency and fallback behavior
