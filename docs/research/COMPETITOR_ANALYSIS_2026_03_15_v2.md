# Competitor Analysis: One Brain vs. OpenMemory, Mem0, Supermemory
### v2 — Fresh parse against current code

Last updated: 2026-03-15 (WAT)
Author: Paul + Claude

**Note:** This is a second-pass analysis. The first analysis (`COMPETITOR_ANALYSIS_2026_03_15.md`,
same date) was written before T1–T6 were implemented. This document covers the post-implementation
state of One Brain (16 MCP tools, LLM ingest, typed recency, auto-conflict, `brain.profile`,
`brain.fact_history`, `validUntil` filtering) against the current state of all three competitors
as of March 2026.

---

## What Each System Is Solving (Refreshed)

| System | Core thesis (March 2026) |
|---|---|
| **One Brain** | Continuity OS for AI agents — scoped, typed, multi-actor memory with audit, handoff, convention enforcement, and LLM-powered ingestion |
| **OpenMemory (caviraoss)** | Now fully rewritten. Self-hosted cognitive engine: 5-sector brain model, temporal knowledge graph (valid_from/valid_to), associative waypoint graph, composite scoring, connectors (GitHub / Notion / Drive / OneDrive / Web Crawler), Python + Node SDKs, MCP server, VS Code extension |
| **Mem0** | Production-grade managed memory: layered memory model (conversation → session → user → org), graph memory (entity–relation triples, async), pluggable vector/LLM backends, rerankers, multimodal, webhooks, SOC 2, 50ms latency claim, async-by-default v1 |
| **Supermemory** | "Context engineering infrastructure" — managed RAG + memory, automatic static/dynamic user profiles, graph relationships (update / extends / derives), AST-aware code chunking, temporal forgetting, connectors (GitHub / Gmail / Drive / Notion / OneDrive / S3 / Web), MemoryBench (open benchmark framework), `isStatic` flag per memory |

---

## Architecture Comparison

| Dimension | One Brain | OpenMemory | Mem0 | Supermemory |
|---|---|---|---|---|
| **Storage** | PostgreSQL + pgvector | SQLite / Postgres | Pluggable (Qdrant, pgvector, Redis, FAISS, Milvus, Pinecone, Mongo, …) | Postgres + custom Cloudflare Durable Objects vector engine |
| **Memory model** | Typed: Fact / Decision / Task / Convention / EventLog | 5 cognitive sectors (episodic / semantic / procedural / emotional / reflective) + temporal KG | 4-layer stack: Conversation → Session → User → Org | Memory graph: documents → extracted memories (`isStatic` / dynamic) + Profiles (static / dynamic) |
| **Retrieval** | Hybrid: lexical×2 + vector×1.4 + typedRecency×0.6 + provenance×0.4 + confidence×0.5 | Composite: 0.6×similarity + 0.2×salience + 0.1×recency + 0.1×waypoint | Vector + optional reranker + keyword expansion + filter_memories flag | Hybrid: semantic + rerank + `rewriteQuery` + AST-aware chunking; mode `hybrid` default |
| **Conflict resolution** | Similarity threshold (≥0.92) → auto `supersedesFactId`; `conflictStrategy` param | Automatic: new fact closes previous via `valid_from`/`valid_to`; confidence decay | LLM decides ADD / UPDATE / DELETE / NONE per fact | Graph rel: `updates` (replaces) / `extends` (enriches) / `derives` (infers); `isLatest` flag; versioned PATCH |
| **Temporal expiry** | `validUntil` filtered at query time (WHERE clause enforced) | Sector-specific decay λ + `valid_to` on temporal KG | `expiration_date` per memory (caller must set explicitly) | Automatic temporal forgetting ("exam tomorrow" → auto-forgotten after date); no explicit setting needed |
| **Profile primitive** | `brain.profile` → `identity`, `activeState`, `conventions`, `formattedPrompt` (0-query) | None | None | `profile(containerTag)` → `{ static[], dynamic[] }` + optional search in same call; ~50ms |
| **Scoping** | `scopeType` (individual/team/org/entity) + `projectId` + channels — hard enforced | User-level only | `user_id` + `agent_id` + `run_id` + `session_id` | `containerTag` (flat namespace); merge / delete container tags |
| **Graph / entity links** | `EventLink` citations; `supersedesFactId` chain | Waypoint associative graph + temporal KG | Optional full graph (Neo4j, etc.) — async, appended to search results | Knowledge graph: Update / Extends / Derives relations; visual graph dashboard; viewport query API |
| **Fact history** | `brain.fact_history` → walks `supersedesFactId` chain (depth-50 cap) | Timeline API: point-in-time queries, change detection | No native per-memory history endpoint | v4: `PATCH` preserves `isLatest=false` versions; `list-memory-entries-with-history` endpoint |
| **Ingest pipeline** | `brain.ingest_text` → LLM extraction (gpt-4o-mini, Zod-validated) → typed upserts | SDK `add()` + Connectors (GitHub, Notion, Drive, OneDrive, Web Crawler) | Conversation `add()` + `direct_import` bulk + multimodal (images, PDFs via URL/Base64) | Connectors (GitHub, Gmail, Drive, Notion, OneDrive, S3, Web Crawler) + AST chunking + batch add |
| **Memory categories** | Hardcoded types (fact/decision/task/convention) | Sector classification (5 sectors auto-assigned) | 15 default categories; project-level custom categories (e.g. "lifestyle_management_concerns") | `isStatic` boolean; automatic `static` vs `dynamic` separation |
| **MCP** | 16 typed tools, stdio JSON-RPC 2.0 | 5 tools (`store`, `query`, `list`, `get`, `reinforce`), HTTP transport | No MCP | Cloud MCP v4, OAuth |
| **Webhooks / events** | `brain.capture_event` + tool lifecycle events + `EventLink` | None documented | Yes — `memory_add`, `memory_update`, `memory_delete`, `memory_categorize` | No public webhook docs |
| **Deployment** | Self-hosted (Docker + pgvector) | Self-hosted / Docker / Railway / Render / DigitalOcean | Self-hosted OSS + managed cloud (SOC 2) | Cloud-primary (Cloudflare Durable Objects) |
| **Benchmarks / eval** | Release-gated M3 eval harness (p95=87ms, 100% citations, 0 leaks) | None | LOCOMO +26% vs OpenAI Memory (paper arXiv 2504.19413) | MemoryBench (open framework); self-reports #1 on LongMemEval, LoCoMo, ConvoMem |

---

## Section 1: What Competitors Are Doing Better Than One Brain

### 1.1 Mem0 + Supermemory — True memory layers with 4 semantic tiers

**What they do:**

Mem0 now ships a formal 4-tier memory stack:
- **Conversation** — in-flight turn context (attention + working memory + history)
- **Session** — multi-step task context (resets on completion via `session_id`)
- **User** — long-term personalization across sessions (`user_id`)
- **Org** — shared knowledge for multi-agent / multi-user systems

Supermemory's parallel model:
- **Dynamic memories** — recent, context-specific, can be forgotten
- **Static memories** (`isStatic: true`) — permanent identity traits ("name is Alex", "lives in Seattle")

**The gap in One Brain:**

One Brain has no concept of **memory lifetime tiers**. Every `Fact` persists with identical durability. There's no way for a caller to say "this fact is relevant only for this session" or "this is a permanent identity trait that should never decay."

- A temporary note ("I'm debugging the auth service today") and a permanent trait ("team uses TypeScript") get the same persistence class.
- The `validUntil` field exists and is now enforced, but callers must know to set it explicitly — there's no automatic short-term / long-term classification.

**What to copy:**

Add an optional `memoryTier` enum to `FactWriteSchema`:
```typescript
memoryTier: z.enum(["session", "user", "org"]).default("user").optional()
```
- `session` facts: automatically set `validUntil = now + 24h` unless overridden
- `user` facts: current behavior (no auto-expiry)
- `org` facts: cascaded to all members of the scope's org (future feature)

This requires zero schema migration — `validUntil` already exists.

---

### 1.2 Supermemory — Three-relation knowledge graph (update / extends / derives)

**What they do:**

Supermemory's graph creates explicit typed relationships between memory nodes:
- `updates`: new fact replaces old one — `isLatest=false` on old
- `extends`: new fact adds detail without replacing
- `derives`: system *infers* a new fact from patterns across existing memories

Example inferred fact: "User frequently discusses payment APIs and fraud detection" + "User is PM at Stripe" → derived: "User likely works on Stripe's core payments product"

**The gap in One Brain:**

`supersedesFactId` only models one relationship: supersession. There is no `extends` concept (enrichment) and no `derives` (inference). Two facts can't be related without one destroying the other.

**What to copy:**

Add `linkedFactId` and `linkType: "extends" | "supersedes" | "derives"` to `FactWriteSchema`. This is additive — `supersedesFactId` can remain for backward compat:
```typescript
linkedFactId: z.string().optional(),
linkKind: z.enum(["supersedes", "extends", "derives"]).optional()
```
Expose traversal in `brain.fact_history` to return the full link graph, not just the linear `supersedesFactId` chain.

---

### 1.3 OpenMemory — Automatic temporal knowledge graph with `valid_from`/`valid_to`

**What they do:**

OpenMemory's temporal KG is the most sophisticated time-handling in any of the three competitors:
- Every fact has `valid_from` + `valid_to` (truth windows, not just expiry)
- When a new contradicting fact arrives, the previous one's `valid_to` is automatically set to the new fact's `valid_from` — Alice's CEO tenure closes when Bob takes over
- Point-in-time queries: "what was true on 2024-01-01?"
- Timeline reconstruction: "show me CompanyX's CEO history"
- Change detection API: "what changed about CompanyX between two dates?"

**The gap in One Brain:**

`validFrom` + `validUntil` exist in the schema but:
1. `validFrom` is never set by `upsertFact` — it defaults to `createdAt`
2. When a fact is superseded, the superseded fact's `validUntil` is not automatically set to the new fact's `createdAt`
3. No point-in-time query capability
4. Timeline is event-only (`fetchTimeline`), not fact-level

**What to copy:**

**High-ROI, low-effort**: When `upsertFact` sets a `supersedesFactId`, automatically update the superseded fact's `validUntil` to `now`:
```typescript
if (supersedesFactId) {
  await prisma.fact.update({
    where: { id: supersedesFactId },
    data: { validUntil: new Date() }
  })
}
```
This closes the truth window on old facts automatically and makes `brain.fact_history` a complete timeline.

---

### 1.4 Mem0 — Custom memory categories for domain-specific tagging

**What they do:**

Mem0 ships with 15 default memory categories (`personal_details`, `professional_details`, `health`, `technology`, etc.) and lets projects define custom categories with natural language descriptions that the LLM uses to classify memories:
```python
client.project.update(custom_categories=[{
    "compliance_events": "Regulatory requirements, audit findings, remediation steps"
}])
```
Every memory gets auto-tagged on write. Categories become filterable metadata. This matters a lot for domain-specific agents (healthcare, legal, finance).

**The gap in One Brain:**

One Brain's typed model (Fact / Decision / Task / Convention) is semantically richer than plain string tags, but it gives no domain-level classification within a type. All facts are `Fact`s — there's no way to query "all technology facts" vs "all personal preference facts" within a scope.

**What to copy:**

Add an optional `category` string field to `FactWriteSchema` (free-form, caller-defined). No LLM tagging needed initially:
```typescript
category: z.string().max(64).optional()
```
Surface it in `brain.search` filters and `brain.context_packet` retrieval logic. The `brain.ingest_text` LLM extraction prompt can populate it automatically.

---

### 1.5 OpenMemory + Supermemory — First-class connectors for passive ingestion

**What they do:**

Both OpenMemory and Supermemory support automatic memory ingestion from external sources without any agent action:
- **OpenMemory connectors:** GitHub, Notion, Google Drive, Google Sheets/Slides, OneDrive, Web Crawler
- **Supermemory connectors:** GitHub, Gmail, Google Drive, Notion, OneDrive, S3, Web Crawler

Supermemory's connector model is particularly complete: sync on connection, periodic re-sync, webhooks for real-time updates, and `containerTag` routing.

**The gap in One Brain:**

`brain.ingest_text` requires a calling agent to push text. There's no pull mechanism — no connectors, no scheduled sync, no webhook receiver that would pull a Notion doc or a GitHub PR into memory automatically.

**What to copy:**

A lightweight connector abstraction is a sprint-level feature:
1. Define a `Connector` interface: `{ source: "github" | "notion" | "gdrive", credentials, scopeId, syncFrequency }`
2. A cron job or event-loop that calls `brain.ingest_text` for each connector's output
3. Webhook receiver endpoint on the ingest-service HTTP server

The entire write path already exists — `brain.ingest_text` → LLM extraction → batch upsert. The connector is just the trigger.

---

### 1.6 Supermemory — `profile()` combines profile + search in a single call

**What they do:**

Supermemory's profile API supports an optional `q` parameter that returns both the user profile AND targeted search results in a single HTTP round-trip:
```typescript
const result = await client.profile({
  containerTag: "user_123",
  q: "deployment errors"  // optional
});
// profile.static, profile.dynamic, AND searchResults in one call
```
This eliminates the need for agents to make two round-trips (profile + search) at the start of a session.

**The gap in One Brain:**

`brain.profile` returns `formattedPrompt` but no targeted search results. An agent that wants both profile context and task-relevant hits must call `brain.profile` and `brain.search` separately.

**What to copy:**

Add an optional `query` param to `ProfileInputSchema`:
```typescript
query: z.string().optional()
```
When present, run `hybridRetrieve` in parallel with the profile queries and include a `searchHits` array in `ProfileOutputSchema`. Zero new infrastructure — it's just combining two existing operations.

---

### 1.7 Mem0 — Webhooks for memory lifecycle events

**What they do:**

Mem0 fires webhooks on `memory_add`, `memory_update`, `memory_delete`, `memory_categorize`. Callers can subscribe external services (analytics, audit pipelines, search indexers) to memory lifecycle events without polling.

**The gap in One Brain:**

`brain.capture_event` records events internally and `EventLink` supports citations, but there's no outbound webhook mechanism. Operators can't subscribe an external service to react to "a new fact was written to scope X."

**What to copy:**

The existing `EventLog` is the right internal event bus. A webhook dispatcher that reads from it and fans out to registered HTTP endpoints is a clean addition:
```typescript
// tenant has a webhooks table:
// { tenantId, url, eventTypes: string[], secret }
// After appendEventLog succeeds, fire webhooks matching eventType
```
This is a pure addition to the ingest-service HTTP server — no schema changes to core memory models.

---

## Section 2: Where One Brain Is Definitively Stronger

### 2.1 Typed memory — the most structurally differentiated

None of the three competitors have anything equivalent:
- **Mem0**: all memories are flat strings with an auto-category tag
- **OpenMemory**: text strings in one of 5 cognitive sectors
- **Supermemory**: text memories with `isStatic` boolean

**One Brain**: `Fact` (key/valueJson/confidence), `Decision` (title/rationale/status), `Task` (assignee/dueAt/status), `Convention` (cascade org→project→individual), `EventLog` (append-only). Each has its own write contract, validation schema, retrieval path, display semantics, and recency decay constant.

A task with a due date, a decision with rationale and an owner, and a convention with a scope cascade are fundamentally different objects. None of the competitors can represent this.

### 2.2 Convention cascade — team operating agreements as first-class memory

No competitor has any concept equivalent to team working norms as a queryable memory type. "We always write handoffs before closing tasks" is unrepresentable in any of the three.

One Brain's `Convention` records cascade `org → project → individual`, with the narrower scope winning on conflict. Default conventions are auto-seeded on tenant creation. `brain.get_conventions` exposes them. `compileContextPacket` auto-merges conventions and detects gaps.

### 2.3 Multi-actor, multi-scope isolation is a security contract

- **Mem0**: `user_id`/`agent_id`/`run_id` — caller-supplied, no enforcement
- **Supermemory**: `containerTag` — flat namespace, merge only
- **OpenMemory**: no multi-tenancy at engine level

**One Brain**: `SCOPE_REQUIRED` is an enforced contract error — retrieval is blocked without a scope. `scopeMatches()` enforces scope in `hybridRetrieve`. ACL deny rules block specific tools per principal. Tenant identity comes from JWT claim, not caller-supplied IDs.

### 2.4 Handoff discipline as a protocol primitive

None of the three competitors have any concept of agent handoff. One Brain's `brain.resume_state`, `brain.handoff_state`, `nextActionRequired: "write_handoff"` nudge, and `SessionTracker` form a complete continuity protocol that no competitor is building toward.

### 2.5 Release-gated eval harness

| Gate | Threshold | Current |
|---|---|---|
| Leak rate | = 0 | **0** |
| PII violations | = 0 | **0** |
| Citation coverage | ≥ 0.99 | **1.0** |
| p95 context packet | ≤ 800ms | **87ms** |
| Adversarial failures | = 0 | **0** |
| Switch-client pass rate | ≥ 0.90 | **1.0** |
| Resume completeness | ≥ 0.85 | **1.0** |
| Missing context incidents | ≤ 1 | **0** |

Mem0 has a published academic benchmark; Supermemory built MemoryBench (open framework). Neither blocks releases. One Brain is the only one of the four where correctness is a blocking condition.

### 2.6 Session-level behavioral hints in every response

`_sessionHints` are injected into every MCP tool response by `SessionTracker`. No competitor guides agent memory hygiene in real time.

### 2.7 Deterministic embedding fallback

FNV-1a hash-based 1536-dim vectors for offline testing and CI with zero external dependencies. All three competitors require an API key or running embedding server to function.

---

## Section 3: Updated Priority Action Items

Items from the first analysis (T1–T6) are shipped. The following are the new gaps.

### Tier 1 — High impact, low effort (< 1 day each)

**N1: Auto-close superseded fact's `validUntil`**

In `upsertFact`, when `supersedesFactId` is set, immediately update `validUntil` on the superseded fact:
```typescript
await prisma.fact.update({ where: { id: supersedesFactId }, data: { validUntil: new Date() } })
```
This completes the temporal truth window model, makes `brain.fact_history` a genuine fact timeline, and closes the OpenMemory temporal KG gap without any schema migration.

**N2: Add `query` param to `brain.profile`**

Extend `ProfileInputSchema` with `query?: string`. When present, run `hybridRetrieve` in parallel with profile fetches and include `searchHits` in output. Mirrors Supermemory's profile+search single-call pattern. One Brain already has `hybridRetrieve` — this is pure composition.

---

### Tier 2 — Medium effort, meaningful differentiation (1–3 days)

**N3: `memoryTier` on `FactWriteSchema`**

Enum: `"session" | "user" | "org"`. `session` facts auto-set `validUntil = now + 24h`. No schema migration needed. Mirrors Mem0 and Supermemory's lifetime tier model. Gives callers a semantic handle on memory durability without knowing about `validUntil` directly.

**N4: `category` field on `FactWriteSchema`**

Optional free-form string (max 64 chars). Surface in search filters. Populated automatically by `brain.ingest_text`'s LLM extraction prompt. Mirrors Mem0's custom categories feature for domain-specific tagging. Zero schema migration — add a nullable column.

**N5: Auto-close superseded fact: extend `linkKind` to `extends` | `supersedes` | `derives`**

Replace the single `supersedesFactId` scalar with a `linkedFactId + linkKind` pair on writes. Backward compat: `supersedesFactId` writes become `linkKind: "supersedes"` automatically. Enables richer graph traversal in `brain.fact_history` and future reasoning queries.

---

### Tier 3 — Larger investment, expands surface area (3–7 days)

**N6: Outbound webhooks for memory lifecycle events**

`EventLog` is already the internal event bus. A webhook dispatcher table (`tenantId, url, secret, eventTypes[]`) + async HTTP fanout covers the Mem0 webhook gap. Unblocks operator-level integrations (analytics, search re-indexing, external audit).

**N7: Connector abstraction**

Define a `Connector` model (`source`, `credentials`, `scopeId`, `syncFrequency`). A scheduled poller calls the source API, produces raw text, routes to `brain.ingest_text`. Start with GitHub (fetch PR bodies + README), then Notion. The entire write path is already built — this is purely the pull trigger layer.

---

## Summary

Since the first analysis, One Brain has shipped all six originally identified gaps:
- `validUntil` enforcement (T1) ✅
- Type-differentiated recency decay (T2) ✅
- Auto-conflict resolution on upsert (T3) ✅
- `brain.profile` zero-query primitive (T4) ✅
- `brain.fact_history` lineage traversal (T5) ✅
- `brain.ingest_text` LLM extraction (T6) ✅

The competitors have also evolved in that window. New gaps to close:

| Gap | ROI | Effort |
|---|---|---|
| N1 — Auto-close superseded `validUntil` | Very high | ~1h |
| N2 — `brain.profile` with inline `query` | High | ~2h |
| N3 — `memoryTier` on facts | High | ~3h |
| N4 — `category` field on facts | Medium | ~2h |
| N5 — `linkKind` enum (`extends`/`derives`) | Medium | ~4h |
| N6 — Outbound webhooks | Medium | ~1 day |
| N7 — Connector abstraction | High (surface) | ~3–5 days |

One Brain's structural advantages — typed memory, convention cascade, enforced multi-scope isolation, handoff protocol, and release-gated eval — remain un-copied by any competitor and should be actively marketed as the differentiation.

The retrieval quality and ergonomics gaps (N1–N4) are the highest-ROI next actions and can be done without architectural changes.
