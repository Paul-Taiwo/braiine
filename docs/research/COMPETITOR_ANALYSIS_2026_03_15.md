# Competitor Analysis: One Brain vs. OpenMemory, Mem0, Supermemory

Last updated: 2026-03-15 (WAT)
Author: Paul + Claude

---

## Overview

This document is a deep architectural comparison of One Brain against the three most relevant
emerging AI memory systems as of March 2026: OpenMemory (caviraoss), Mem0 (mem0ai), and
Supermemory (supermemoryai). It captures what each system does well that we should consider
copying, and where One Brain is genuinely differentiated.

The earlier benchmark (`COMPETITOR_BENCHMARK.SPEC.md`, 2026-03-04) compared Mem0, Letta,
CrewAI, and LangGraph at the architecture-selection stage. This document is a product-level
and code-level comparison now that V2 is shipped.

---

## What Each System Is Solving

| System | Core Thesis |
|---|---|
| **One Brain** | Continuity OS for AI agents — scoped, typed, multi-actor memory with audit, handoff, and convention enforcement |
| **OpenMemory** | Self-hosted cognitive memory with a 5-sector brain model and associative waypoint graph |
| **Mem0** | Production-grade LLM-extracted facts with LLM-driven conflict resolution and pluggable backends |
| **Supermemory** | Managed cloud memory API with auto-maintained user profiles, hybrid search, and benchmark-leading accuracy |

---

## Architecture Comparison

| Dimension | One Brain | OpenMemory | Mem0 | Supermemory |
|---|---|---|---|---|
| **Storage** | PostgreSQL + pgvector | SQLite / Postgres | Pluggable (Qdrant, Weaviate, pgvector, FAISS, etc.) | Cloud (opaque) |
| **Memory model** | Typed entities: Fact / Decision / Task / Convention / Entity + append-only EventLog | 5 cognitive sectors (episodic / semantic / procedural / emotional / reflective) | LLM-extracted untyped fact strings | Extracted facts + static/dynamic user profiles |
| **Retrieval scoring** | Hybrid: lexical×2 + vector×1.4 + recency×0.6 + provenance×0.4 + confidence×0.5 | Composite: 0.6×similarity + 0.2×salience + 0.1×recency + 0.1×waypoint | Vector cosine + optional reranker | Hybrid RAG + memory fusion (opaque) |
| **Conflict resolution** | Schema: `supersedesFactId` chain + `validFrom`/`validUntil` (not enforced at query time yet) | Salience decay + reinforcement on retrieval | LLM decides ADD / UPDATE / DELETE / NONE per fact | Automatic contradiction resolution + temporal expiry |
| **Scoping** | `scopeType` (individual/team/org/entity) + `projectId` + `channels` — hard enforced at query time | User-level only | `user_id` + `agent_id` + `run_id` | `containerTag` (flat namespace) |
| **Graph** | Evidence links between events (`EventLink`) | Single-waypoint associative graph, reinforced on retrieval | Optional full graph (Neo4j etc.) | Internal (opaque) |
| **MCP support** | Yes — 13 typed tools, stdio JSON-RPC 2.0 | Yes — 5 tools, self-hosted | No (API-level only) | Yes — cloud, OAuth |
| **Deployment** | Self-hosted (Docker + pgvector) | Self-hosted / local-first | Self-hosted + managed platform | Cloud (primary) |
| **Eval / benchmarks** | Release-gated eval harness (M3) — p95=83ms, 100% citation coverage, 0 leaks | None | +26% vs OpenAI Memory (LOCOMO, arXiv:2504.19413) | #1 LongMemEval 81.6%, #1 LoCoMo, #1 ConvoMem |

---

## Section 1: What Competitors Are Doing Better

### 1.1 Mem0 — LLM-as-judge conflict resolution

**What they do:**

When `memory.add()` is called, Mem0:
1. Embeds the new content.
2. Finds top-5 most similar existing memories via vector search.
3. Makes a **second LLM call** that decides for each existing memory: `ADD` (new fact), `UPDATE` (modify existing), `DELETE` (supersede), or `NONE` (ignore).

The LLM, not a rule engine, decides what happens to conflicting facts.

**What we do:**

One Brain has `supersedesFactId`, `validFrom`, and `validUntil` in the `Fact` schema, but these
are populated only if the writing agent explicitly knows about the conflict. If the agent
calls `brain.upsert_fact` with a new contradicting claim, a new fact is inserted alongside
the old one — both remain "active" in retrieval.

**The gap:**

We can accumulate conflicting facts silently. An agent that writes "Paul prefers dark mode"
then later "Paul prefers light mode" leaves both facts in the index.

**What to copy:**

Before persisting a new fact, run a vector search for semantically similar existing facts.
For cosine similarity ≥ 0.92, auto-update via the `supersedesFactId` chain instead of
inserting a duplicate. A pure similarity threshold approach (no extra LLM call) covers 80%
of cases. The LLM fallback can be added later for ambiguous conflicts.

---

### 1.2 Supermemory — The `profile()` primitive

**What they do:**

One API call returns a structured profile with two pre-computed layers:
- `profile.static`: stable long-term facts ("Senior engineer at Acme, uses Vim, prefers TypeScript")
- `profile.dynamic`: recent working context ("debugging rate limits, on the auth migration")

Response time: ~50ms. No query required. The caller injects it straight into the system prompt.
Agents immediately know the user without having to know what to search for.

**What we do:**

`brain.context_packet` is conceptually similar but requires a task/query. `brain.resume_state`
is query-free but returns raw structured data — open commitments, conventions, detected gaps.
There is no zero-query, pre-formatted profile string ready for system prompt injection.

**The gap:**

At session start, before the agent has a query, there's no way to get "who is this person
and what are they working on" as a single, already-formatted prompt injection.

**What to copy:**

Add `brain.profile` tool:
- `identity`: stable facts about the actor filtered by `storedBy: actorId`
- `active_state`: open tasks + recent decisions
- `conventions`: top conventions for this scope
- `formatted_prompt`: pre-rendered string ready to paste into system prompt

This is a composition of what we already have. The key innovation is making it zero-query
and returning a `formatted_prompt` string — not just structured data.

---

### 1.3 OpenMemory — Cognitive sector decay

**What they do:**

Each memory belongs to one or more of 5 sectors, each with a different exponential decay rate:

| Sector | Purpose | Decay λ |
|---|---|---|
| `episodic` | Events, experiences | 0.015 (fast) |
| `semantic` | Facts, definitions | 0.005 |
| `procedural` | Step-by-step skills | 0.008 |
| `emotional` | Feelings, sentiments | 0.020 (fastest) |
| `reflective` | Meta-cognition, insights | 0.001 (slowest) |

Salience decays as `salience × e^(-λ × days_since_last_seen)`. Retrieval reinforces salience
(+0.1 per hit). The system forgets stale episodic events naturally without explicit deletion.

**What we do:**

One Brain applies a flat 30-day recency decay across all memory types. `staleAt` exists in
the `Fact` schema but is not enforced at query time. A task due yesterday and a convention
set 6 months ago both get the same recency treatment.

**The gap:**

All memory types decay at the same rate. Short-lived operational notes persist at the same
weight as durable architectural decisions.

**What to copy:**

Apply type-specific recency weights in `hybridRetrieve`. Adapt to our type system (not
cognitive sectors):

| Memory type | Recency modifier | Rationale |
|---|---|---|
| `Task` (past `dueAt`) | 0.05× | Near-zero after deadline passes |
| `Task` (open) | 1.5× | Boosted — open commitments stay hot |
| `Decision` | 0.9× | Mostly stable; slow decay |
| `Fact` (convention) | 1.0× | Standard |
| `Fact` (preference) | 0.8× | Can change; mild decay |
| `Convention` | 1.2× | Team norms should persist strongly |

This requires no schema changes — only changes to the scoring weights in `memory-core/src/index.ts`.

---

### 1.4 Supermemory — Automatic temporal expiry

**What they do:**

"I have an exam tomorrow" is automatically expired after the date passes. New contradicting
facts ("I moved to SF") supersede old ones ("I live in NYC") automatically. The engine infers
time-bound facts and removes them from the active memory surface.

**What we do:**

`validUntil` exists in the `Fact` schema. But queries do not filter on it — expired facts
still appear in search results unless explicitly cleaned up.

**The gap:**

One `WHERE` clause is missing. Expired facts leak into context packets.

**What to copy:**

Add `WHERE (valid_until IS NULL OR valid_until > NOW())` to all fact queries in
`memory-core`. Also consider LLM-based extraction of temporal hints during `upsert_fact`
to auto-populate `validUntil` for time-bound statements ("meeting tomorrow at 3pm",
"deadline is Friday").

This is the highest-ROI fix: one line of SQL, zero schema changes.

---

### 1.5 Mem0 — Full audit history per memory entity

**What they do:**

Every ADD / UPDATE / DELETE mutation on a memory is logged to a SQLite history table.
`memory.history(memory_id)` returns the full lifecycle of a single fact with timestamps,
actor, and the before/after values.

**What we do:**

`PacketTrace` audits tool calls. `EventLog` is the append-only event source. But there is no
way to get "show me every version this specific fact went through." The `supersedesFactId`
chain exists in schema but there is no tool to walk it.

**What to copy:**

Expose `brain.fact_history(factKey, scope)` that:
1. Finds the current `Fact` by key + scope.
2. Walks the `supersedesFactId` chain backwards.
3. Returns each version with `createdAt`, `storedBy`, `sessionRef`, and `valueJson`.

The data is already there — this is purely an exposure gap.

---

### 1.6 OpenMemory — Rich document ingestion pipeline

**What they do:**

OpenMemory ingests PDFs, DOCX, TXT, HTML/URLs, audio (OpenAI Whisper), and video
(ffmpeg → Whisper). Content is chunked (2048 tokens, 256 overlap), each chunk classified
into a sector, embedded, and stored as memories.

**What we do:**

One Brain is 100% agent-driven. All memory is written by agents via MCP tools. Documents
don't become memories unless an agent reads them and explicitly calls `brain.upsert_fact`.

**The gap:**

We can't ingest a PRD, a meeting transcript, or a decision document and have its content
become queryable facts and decisions.

**What to copy:**

Add a `brain.ingest_text(content, format, scope)` tool that:
1. Takes raw text / markdown.
2. Runs an LLM extraction pass to produce `Fact[]`, `Decision[]`, `Task[]`, `Convention[]`.
3. Batch-upserts via the existing write primitives.
4. Returns a summary of what was extracted.

The write layer already exists. What's missing is the extraction step.

---

## Section 2: Where One Brain Is Better Than All Three

### 2.1 Memory is typed, not just strings

**What competitors do:**

- Mem0: stores memories as plain text strings ("User prefers dark mode").
- OpenMemory: text string + a sector tag.
- Supermemory: extracted fact strings + static/dynamic buckets.

None of them model the semantic difference between a decision, a task, and a fact.

**What we do:**

One Brain has distinct Prisma models — `Fact` (key/valueJson + confidence), `Decision`
(title/rationale/owner/status), `Task` (assignee/dueAt/status), `Convention` (cascaded
org→project→individual), `Entity` (people/orgs/projects). Each has its own schema, write
contract, retrieval path, and display semantics.

**Why it matters:**

A task with a due date, a decision with rationale, and a fact with confidence are fundamentally
different objects that should be stored, scored, and presented differently. Treating them as
undifferentiated strings produces agents that cannot reason about "what kind of thing is this
and how should I use it?"

---

### 2.2 Convention cascade — team knowledge as first-class memory

**What competitors do:**

None of Mem0, OpenMemory, or Supermemory model team working norms, conventions, or standards
as a queryable memory type. "We always write handoffs before closing tasks" is not
representable in any of them.

**What we do:**

`Convention` records cascade across `org → project → individual` scope, with the narrower
scope winning on conflict. Tenant creation auto-seeds 3 default conventions. `brain.get_conventions`
surfaces them directly. `compileContextPacket` automatically merges DB conventions with
hardcoded defaults, and gaps are detected if none exist.

**Why it matters:**

This is the memory layer that makes an agent a member of a team — not just someone who knows
user preferences, but someone who knows the team's operating agreements. No competitor is
doing this.

---

### 2.3 Multi-actor, multi-scope isolation is a hard contract

**What competitors do:**

- Mem0: `user_id`/`agent_id`/`run_id` — isolation is best-effort; no enforced project scope.
- Supermemory: `containerTag` — flat namespace, no sub-scope enforcement.
- OpenMemory: no multi-tenancy at the engine level.

**What we do:**

`SCOPE_REQUIRED` is an enforced error — retrieval is blocked without `projectId` or channels.
`scopeMatches()` enforces scope in `hybridRetrieve`. ACL rules can deny specific tools per
principal. Tenant isolation comes from the JWT claim, not from caller-supplied IDs (ADR:
`docs/decisions/2026-03-08-jwt-identity-model.md`).

**Why it matters:**

An agent serving multiple users or projects cannot accidentally cross scope boundaries. This
is a security contract, not a convention. None of the competitors are close to this.

---

### 2.4 Handoff discipline as a protocol primitive

**What competitors do:**

None of them have any concept of agent handoff, session continuity, or client-switching
management. Switching from Cursor to Claude loses all context in every competitor system.

**What we do:**

`brain.resume_state`, `brain.handoff_state`, and the task-done nudge
(`nextActionRequired: "write_handoff"`) form a complete session continuity protocol.
`SessionTracker` in stdio mode monitors whether resume/handoff were called per connection and
injects `_sessionHints` to correct agent behavior in real time. The eval harness measures
`switchClientPassRate` (currently 1.0) and `resumeCompleteness` (currently 1.0).

**Why it matters:**

One Brain is not a memory layer — it is a continuity operating system for agents. No
competitor is solving the same problem at the same depth.

---

### 2.5 Release-gated eval harness

**What competitors do:**

- Mem0: benchmarked in a published paper (LOCOMO), but not a release gate.
- Supermemory: built MemoryBench (open benchmark framework), but not a release gate.
- OpenMemory: no benchmarks cited.

**What we do:**

`m3:eval` is part of the `validate` script — it blocks release. Current passing thresholds:

| Gate | Threshold | Current |
|---|---|---|
| Leak rate | = 0 | 0 |
| PII violations | = 0 | 0 |
| Citation coverage | ≥ 0.99 | 1.0 (100%) |
| p95 context packet | ≤ 800ms | 83ms |
| Adversarial failures | = 0 | 0 |
| Switch-client pass rate | ≥ 0.90 | 1.0 |
| Resume completeness | ≥ 0.85 | 1.0 |
| Missing context incidents | ≤ 1 | 0 |

**Why it matters:**

"Memory quality" is a blocking condition for shipping. We're the only one of the four where
correctness is continuously verified and enforced before every release.

---

### 2.6 Session-level behavioral hints in every response

**What competitors do:**

None. Memory systems return results. They do not guide agent behavior.

**What we do:**

`_sessionHints` are appended to every tool response by `SessionTracker`. If the agent
skipped `resume_state`, it gets told. If it did 3 reads with 0 writes, it gets told. If it
wrote facts but never called `handoff_state`, it gets told. This shapes agent memory hygiene
in real time without requiring external orchestration.

---

### 2.7 Deterministic embedding fallback

**What competitors do:**

All three require an embedding model to be configured. Mem0 and OpenMemory fail or degrade
without an API key. Supermemory is managed so it's their problem.

**What we do:**

FNV-1a hash with 1536-dim deterministic vectors work offline, in tests, and with zero API
keys. OpenAI failures auto-fall back silently. One Brain is fully testable with zero external
dependencies.

---

## Section 3: Priority Action Items

Ordered by impact-to-effort ratio.

### Tier 1 — High impact, low effort (< 1 day each)

**T1.1 Enforce `validUntil` in queries**

In `memory-core/src/index.ts`, add `WHERE (valid_until IS NULL OR valid_until > NOW())` to
all fact queries in `buildStructuredHits`. This fixes stale fact leakage with zero schema
changes and one SQL clause. Corresponds to Supermemory's temporal expiry.

**T1.2 Type-differentiated recency weights in scoring**

In `hybridRetrieve`, apply memory-type-specific multipliers to the recency component.
Tasks past their `dueAt` → near-zero. Open tasks → boosted. Conventions → strongly
persistent. No schema changes required. Corresponds to OpenMemory's sector decay, adapted
to our type system.

**T1.3 `brain.fact_history` tool**

Walk the existing `supersedesFactId` chain in the `Fact` table and return the full mutation
history. Data is already present — this is purely an exposure gap. Corresponds to Mem0's
`history(memory_id)`.

---

### Tier 2 — Medium effort, major differentiation (1–3 days each)

**T2.1 Auto-conflict resolution on `upsert_fact`**

Before inserting a new fact, vector search for similar existing facts (cosine ≥ 0.92). If
found, auto-supersede via `supersedesFactId` instead of creating a duplicate. Start with
pure similarity threshold — no extra LLM call. Corresponds to Mem0's LLM-as-judge, simplified.

**T2.2 `brain.profile` tool**

Compose `resume_state` + top conventions + key stable facts into a zero-query, pre-formatted
profile for system prompt injection. Returns `identity`, `active_state`, `conventions`, and
`formatted_prompt`. Corresponds to Supermemory's killer `profile()` primitive.

---

### Tier 3 — Larger investment, expands surface area (3–7 days)

**T3.1 `brain.ingest_text` tool**

LLM-based extraction from raw text → Fact[] / Decision[] / Task[] / Convention[], batch-upserted
via existing write primitives. Unlocks ingestion of PRDs, meeting transcripts, decision docs,
and changelogs. Corresponds to OpenMemory's document ingestion pipeline.

---

## Summary

One Brain's core architectural bets — typed memory, enforced scope isolation, convention
cascade, and handoff protocol — are genuinely differentiated and none of the competitors are
close on any of these dimensions.

The gaps are in retrieval quality and developer ergonomics:
1. Stale/expired facts leaking into context (fixable in one SQL clause).
2. Conflicting facts accumulating silently (fixable with similarity-threshold deduplication).
3. No zero-query profile primitive for system prompt injection (buildable from existing primitives).

Fix those three and One Brain is competitive on every retrieval quality dimension while
remaining uniquely strong on the continuity/team/handoff angle that no one else is building.
