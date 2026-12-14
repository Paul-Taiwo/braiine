# One Brain for All Agents — Research & Process Log

Last updated: 2026-03-04 (WAT)
Owner: Noema
Target: B2B infrastructure product (shared cross-agent context via MCP)

## 1) Objective
Build a production-strong V1 where any connected AI system becomes instantly context-aware without prompt bloat.

## 2) Process I’m using

### Step A — Problem framing
- Clarify target user: B2B teams with many agents/models/tools.
- Clarify failure mode to avoid: giant prompts, repeated onboarding, context drift.
- Define hard requirement: low-latency, scoped, auditable context retrieval.

### Step B — Landscape research
- MCP architecture + implementation patterns.
- Agent-memory systems (open-source + managed products).
- Hybrid retrieval design (structured + semantic memory).

### Step C — Architecture synthesis
- Convert research into a concrete V1 system:
  - write path
  - storage model
  - context compiler
  - MCP contract
  - governance/security
  - SLOs

### Step D — Edge-case stress test
- Conflicting facts
- stale context
- cross-tenant leakage
- prompt-injection memory poisoning
- token budget overrun
- connector outage/replay

### Step E — Execution plan
- Turn into implementation artifacts:
  - PRD
  - data model/schema
  - MCP spec
  - milestones + test plan

## 3) Research notes (sources reviewed)

### MCP + protocol architecture
- modelcontextprotocol.io docs (architecture and capability patterns)
- MCP best-practice references (horizontal scaling, low-latency retrieval, deployment guidance)

### Memory & orchestration systems
- Mem0 (OSS + ecosystem integrations)
- CrewAI memory concepts (shared short/long/entity memory)
- Letta/MemGPT memory model ideas

### Retrieval architecture
- Hybrid retrieval references (structured + vector, reranking, enterprise reliability concerns)

## 4) Current architecture direction (proposed V1)

### Core design
- Event-sourced write path + immutable memory events
- Dual-store retrieval model:
  - Postgres (truth/state/provenance/policy)
  - Vector index (semantic recall)
- Context Compiler as the core product moat

### Why this
- Prevents prompt bloat
- Preserves auditability and trust
- Works with multi-agent/multi-model environments
- Aligns with enterprise security and policy constraints

## 5) V1 MCP surface (draft)
- `brain.search(query, scope, k, budget)`
- `brain.context_packet(task, actor, budget)`
- `brain.get_entity(id)`
- `brain.get_timeline(target, window)`
- `brain.upsert_fact(...)`
- `brain.record_decision(...)`
- `brain.record_task(...)`
- `brain.feedback(packet_id, rating)`

## 6) Non-negotiable V1 qualities
- Tenant-safe isolation
- Row-level ACL + provenance/citations
- Token-budget aware context assembly
- p95 latency targets and observability
- Idempotent ingestion and replay-safe connectors

## 7) Edge cases to handle in V1
- Conflicting truths (parallel facts with confidence/provenance)
- Context staleness (validity windows + recency decay)
- Memory poisoning from untrusted source text
- Permission leakage across teams/agents
- Retrieval over-expansion beyond token budget
- Sync duplicates and connector retries

## 8) Next deliverables
1. `ONE_BRAIN_V1_PRD.md` (problem, users, scope, metrics)
2. `ONE_BRAIN_DATA_MODEL.md` (tables/events/indexes/policies)
3. `ONE_BRAIN_MCP_SPEC.md` (tool signatures + response contracts)
4. `ONE_BRAIN_V1_EXECUTION_PLAN.md` (milestones, risks, validation)

---

This file is the live process/research journal and will be updated as work progresses.

## Progress update — 2026-03-04 23:22 WAT

### Researched in this pass
- Compiled architecture benchmark across Mem0, Letta/MemGPT direction, CrewAI memory, LangGraph persistence/memory.
- Collected governance and ACL references from Pinecone, Weaviate, OpenSearch, Azure AI Search, and Postgres RLS.
- Mapped MCP protocol constraints (JSON-RPC model, tools capability, trust-and-safety guidance) to one-brain product boundary design.
- Produced four deliverables:
  1) `ONE_BRAIN_COMPETITOR_BENCHMARK.md`
  2) `ONE_BRAIN_BUILD_VS_BUY.md`
  3) `ONE_BRAIN_RISKS_AND_MITIGATIONS.md`
  4) `ONE_BRAIN_REFERENCE_NOTES.md`

### What remains
- Optional next pass: empirical bake-off (latency/cost/quality) on one fixed workload across candidate backends.
- Optional next pass: confirm latest Letta docs for archival/context hierarchy API details due path migration/404s on some older URLs.
- Optional next pass: convert recommendation into implementation artifacts (MCP contract draft, schema draft, SLO spec) if requested.


## 10) Eval system package added (2026-03-04)
Created:
- ONE_BRAIN_EVAL_PLAN.md
- ONE_BRAIN_GOLD_DATA_SPEC.md
- ONE_BRAIN_GO_NO_GO_GATES.md

What this adds:
- Explicit KPI tree for quality/safety/reliability/cost
- Gold dataset schema and minimum composition targets
- Hard release gates and rollback triggers

Remaining deep-research items:
- Per-use-case target threshold calibration using pilot data
- Evaluation harness implementation details (runner, packet diffing, policy simulator)
- Cost benchmark under representative workload

## 11) Next-step delivery completed (2026-03-05)
Created:
- THRESHOLD_CALIBRATION.SPEC.md
- EVAL_HARNESS_ARCHITECTURE.SPEC.md

Summary:
- Added per-use-case threshold bands + hard global gates.
- Added concrete eval harness architecture: dataset service, runner, policy simulator, packet diff, metric aggregator, gate evaluator, report publisher.
- Defined deterministic run rules and required artifacts.

## 12) Implementation-spec package added (2026-03-05)
Created:
- V1_PRD.SPEC.md
- MCP_CONTRACT.SPEC.md
- DATA_MODEL.SPEC.md
- EXECUTION_PLAN_V1.SPEC.md

Notes:
- This is a draft implementation package intended for review before coding lock.
- Next recommended step: architecture review session to resolve open questions (vector backend, auth claims model, pilot workflows).

## 13) Architecture lock completed (2026-03-05)
Created:
- ARCHITECTURE_LOCK.SPEC.md

Locked decisions:
- Vector backend for V1: pgvector on Postgres (with adapter for future managed migration)
- Auth model: JWT/OIDC minimal claims + strict server-side enforcement
- Pilot workflows: Sales Intelligence, Recruiting Intelligence, CS/Renewal Memory

## 14) Execution handoff package completed (2026-03-05)
Created:
- MICHAEL_EXECUTION_BACKLOG.SPEC.md
- SPRINT_0_IMPLEMENTATION_PLAN.SPEC.md

This defines milestone-by-milestone implementation order, acceptance criteria, and weekly reporting expectations.
