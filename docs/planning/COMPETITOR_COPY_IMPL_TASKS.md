# Implementation Tasks: Features Copied from Competitors

Last updated: 2026-03-15 (WAT)
Source: `docs/research/COMPETITOR_ANALYSIS_2026_03_15.md`

These are the six "what to copy" items from the competitor analysis, converted into
concrete implementation tasks with exact file targets, acceptance criteria, and code-level
detail. Ordered by impact-to-effort ratio.

---

## T1 — Enforce `validUntil` in fact queries

**Inspired by:** Supermemory (automatic temporal expiry)
**Effort:** ~30 minutes
**Risk:** Low — additive WHERE clause only

### Problem

`valid_until` exists in the `facts` table but is never filtered in queries. Expired facts
appear in `brain.search`, `brain.context_packet`, `brain.resume_state`, and
`brain.handoff_state` results indefinitely.

### Files to change

- `services/memory-core/src/index.ts` — `buildStructuredHits()`
- `services/mcp-server/src/index.ts` — `brain.resume_state` and `brain.handoff_state` fact queries

### Exact changes

**`buildStructuredHits` in `memory-core/src/index.ts`** — add `validUntil` filter to the
`prisma.fact.findMany` call (currently line ~247):

```typescript
prisma.fact.findMany({
  where: {
    tenantId: input.tenantId,
    OR: [
      { validUntil: null },
      { validUntil: { gt: new Date() } }
    ]
  },
  // ... rest unchanged
})
```

**`brain.resume_state` in `mcp-server/src/index.ts`** — add same filter to the
`prisma.fact.findMany` inside `buildDefaultRegistry` (currently line ~537):

```typescript
prisma.fact.findMany({
  where: {
    tenantId,
    updatedAt: { gte: minCreatedAt },
    OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
    // ... rest unchanged
  },
  // ...
})
```

**`brain.handoff_state`** — same filter on the `prisma.fact.findMany` (currently line ~676):

```typescript
prisma.fact.findMany({
  where: {
    tenantId,
    id: { in: factIds },
    OR: [{ confidence: null }, { confidence: { gte: 0.6 } }],
    OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
    updatedAt: { gte: minCreatedAt }
  },
  // ...
})
```

Note: Prisma merges two `OR` arrays — rename to use a single `AND` wrapping both conditions
if linter complains about duplicate keys.

### Acceptance criteria

- A fact with `validUntil = yesterday` does not appear in `brain.search` results.
- A fact with `validUntil = null` still appears (null = no expiry).
- A fact with `validUntil = tomorrow` still appears.
- All existing tests pass (no regressions).

### Bonus (optional, later)

During `upsert_fact`, if `valueJson` contains a string that matches a time-bound pattern
("tomorrow", "Friday", "next week", ISO date), auto-populate `validUntil` via a lightweight
NLP heuristic. This mirrors Supermemory's auto-expiry extraction.

---

## T2 — Type-differentiated recency weights in scoring

**Inspired by:** OpenMemory (cognitive sector decay rates)
**Effort:** ~1–2 hours
**Risk:** Low — scoring change only; no schema or query changes

### Problem

`recencyScore()` in `memory-core/src/index.ts` applies a flat 30-day exponential decay
(`e^(-ageDays/30)`) to all memory types equally. A task due two weeks ago and a convention
set six months ago get the same recency weight. This causes:
- Stale open tasks to persist at high weight long after they should be de-prioritized.
- Conventions to decay in relevance when they should be near-permanent.
- Completed decisions to remain hot when they are historical artifacts.

### Files to change

- `services/memory-core/src/index.ts`

### Exact changes

Replace the current `recencyScore` function and its single call site with a type-aware version:

**New helper (add after existing `recencyScore`):**

```typescript
const RECENCY_HALF_LIFE_DAYS: Record<StructuredHit["type"], number> = {
  task: 7,      // tasks decay fast — stale after a week
  decision: 60, // decisions are reference artifacts, slow decay
  fact: 30,     // standard
  event: 14     // timeline events are short-lived context
};

const RECENCY_BOOST: Record<StructuredHit["type"], number> = {
  task: 1.5,    // open tasks are hot; past-due tasks will be caught by validUntil
  decision: 0.9,
  fact: 1.0,
  event: 0.8
};

function typedRecencyScore(updatedAt: string | undefined, type: StructuredHit["type"]): number {
  const at = toTimestamp(updatedAt);
  if (!at) return 0.25;
  const halfLifeDays = RECENCY_HALF_LIFE_DAYS[type];
  const ageDays = Math.max(Date.now() - at, 0) / (1000 * 60 * 60 * 24);
  const raw = Math.exp((-ageDays * Math.LN2) / halfLifeDays);
  return Number((raw * RECENCY_BOOST[type]).toFixed(4));
}
```

**In `hybridRetrieve`, replace all calls to `recencyScore(hit.updatedAt)` with:**

```typescript
// structured path (line ~422):
const recency = typedRecencyScore(hit.updatedAt, hit.type);

// vector-only path (line ~445):
const recency = typedRecencyScore(
  typeof hit.metadata.updatedAt === "string" ? hit.metadata.updatedAt : undefined,
  hit.type
);
```

The existing `recencyScore` function can remain for backward-compat use in other callers
(e.g., `fetchTimeline` if ever scored). Mark it `/** @deprecated use typedRecencyScore */`.

### Acceptance criteria

- A `task` with `updatedAt = 30 days ago` scores noticeably lower than a `fact` with the
  same `updatedAt`.
- A `convention` (stored as `fact` type) with `updatedAt = 90 days ago` still ranks above
  a `task` of the same age.
- `buildStructuredHits` snapshot tests (if any) are updated to reflect new score ranges.
- Eval harness passes all gates (run `pnpm m3:eval`).

---

## T3 — Auto-conflict resolution on `upsert_fact`

**Inspired by:** Mem0 (LLM-as-judge ADD/UPDATE/DELETE/NONE)
**Effort:** ~3–4 hours
**Risk:** Medium — changes the write path; requires careful idempotency handling

### Problem

When `brain.upsert_fact` is called with a fact whose content contradicts an existing fact
(same key, or semantically identical claim), both facts end up in the index. The deduplication
in `buildStructuredHits` only dedupes by key — it picks the highest-confidence/length fact,
but both remain stored and both get embedded.

Example:
- Stored: `key="team.language", value={v:"TypeScript"}`
- New write: `key="team.language", value={v:"Go"}`
- Prisma `upsert` on `(tenantId, key)` handles this correctly via unique index.

But semantic conflicts are not handled:
- Stored: `key="paul.preference.editor", value={v:"Vim"}`
- New write: `key="paul.editor", value={v:"VSCode"}`
- Both remain in the index as separate facts.

### Files to change

- `services/ingest-service/src/db.ts` — `upsertFact()`
- `packages/contracts/src/index.ts` — extend `FactWriteSchema` with optional `conflictStrategy`

### Exact changes

**Step 1 — Add `conflictStrategy` to `FactWriteSchema` in `contracts/src/index.ts`:**

```typescript
export const FactWriteSchema = z.object({
  // ... existing fields ...
  conflictStrategy: z.enum(["auto", "always_insert", "skip_if_similar"]).default("auto")
});
```

**Step 2 — In `ingest-service/src/db.ts`, add conflict check before `upsertFact` Prisma call:**

```typescript
const CONFLICT_SIMILARITY_THRESHOLD = 0.92;

async function findConflictingFact(
  tenantId: string,
  newText: string,
  projectId?: string | null
): Promise<{ id: string; key: string } | null> {
  const embedding = await embedText(newText);
  const vectorLit = toVectorLiteral(embedding);
  const rows = await prisma.$queryRaw<Array<{ sourceId: string; similarity: number }>>`
    SELECT source_id AS "sourceId",
           1 - (embedding <=> ${vectorLit}::vector) AS similarity
    FROM vector_records
    WHERE tenant_id = ${tenantId}
      AND source_table = 'facts'
      ${projectId ? Prisma.sql`AND COALESCE(metadata_json->>'projectId', '') = ${projectId}` : Prisma.empty}
      AND embedding IS NOT NULL
    ORDER BY embedding <=> ${vectorLit}::vector
    LIMIT 5
  `;

  const hit = rows.find((r) => Number(r.similarity) >= CONFLICT_SIMILARITY_THRESHOLD);
  if (!hit) return null;

  return prisma.fact.findUnique({
    where: { id: hit.sourceId },
    select: { id: true, key: true }
  });
}
```

**In the `upsertFact` export function, before the Prisma upsert:**

```typescript
export async function upsertFact(input: FactWrite): Promise<void> {
  const { conflictStrategy = "auto", ...rest } = input;

  if (conflictStrategy === "auto" && !input.supersedesFactId) {
    const newText = `${input.key} ${JSON.stringify(input.valueJson)}`;
    const conflict = await findConflictingFact(
      input.tenantId,
      newText,
      input.scope?.projectId ?? null
    );
    if (conflict && conflict.id !== input.id) {
      // Treat as supersession: link new fact to the conflicting one
      rest.supersedesFactId = conflict.id;
    }
  }

  // ... existing Prisma upsert logic unchanged ...
}
```

### Acceptance criteria

- Writing `paul.editor=Vim` then `paul.editor=VSCode` results in `supersedesFactId` being
  set on the second fact, pointing to the first.
- Writing a clearly unrelated fact does not trigger supersession.
- `always_insert` bypasses the check (for agents that explicitly want two facts).
- `skip_if_similar` returns early without writing if a similar fact exists.
- Idempotent: writing the same fact twice (`id` matches) still behaves correctly.
- No regression in `pnpm m3:eval`.

---

## T4 — `brain.profile` tool (zero-query actor profile)

**Inspired by:** Supermemory (`profile()` primitive — static + dynamic layers, ~50ms, prompt-ready)
**Effort:** ~2–3 hours
**Risk:** Low — read-only, additive tool

### Problem

At session start, before the agent has a task or query, there is no way to get a compact,
prompt-ready summary of "who is this actor and what are they currently working on." Agents
must call `brain.resume_state` and parse structured data themselves. There is no
`formatted_prompt` string for direct system prompt injection.

### Files to change

- `packages/contracts/src/index.ts` — add `ProfileInputSchema`, `ProfileOutputSchema`
- `services/mcp-server/src/index.ts` — add `"brain.profile"` to `McpToolNameSchema`,
  `TOOL_TO_SCOPE`, and `buildDefaultRegistry`

### Exact changes

**`contracts/src/index.ts` — add schemas:**

```typescript
export const ProfileInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema
});

export const ProfileOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  identity: z.array(z.object({ key: z.string(), value: z.unknown() })),
  active_state: z.object({
    openTasks: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
    recentDecisions: z.array(z.object({ id: z.string(), title: z.string() }))
  }),
  conventions: z.array(ConventionSchema),
  formatted_prompt: z.string()
});

export type ProfileInput = z.infer<typeof ProfileInputSchema>;
export type ProfileOutput = z.infer<typeof ProfileOutputSchema>;
```

**`McpToolNameSchema` — add `"brain.profile"` to the enum.**

**`TOOL_TO_SCOPE` — add `"brain.profile": "brain.read"`.**

**`buildDefaultRegistry` — add handler:**

```typescript
"brain.profile": async (input) => {
  const safeInput = ProfileInputSchema.parse(coerceScope(input, claims.sub));
  const { tenantId, actorId, scope } = safeInput;

  const [identityFacts, openTasks, recentDecisions, conventions] = await Promise.all([
    // Stable identity facts: stored by this actor, high confidence, no expiry
    prisma.fact.findMany({
      where: {
        tenantId,
        storedBy: actorId,
        OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
        OR: [{ confidence: null }, { confidence: { gte: 0.7 } }]
      },
      orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
      take: 10,
      select: { key: true, valueJson: true }
    }),
    // Open commitments scoped to this actor
    prisma.commitment.findMany({
      where: {
        tenantId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        NOT: { status: "done" }
      },
      orderBy: { updatedAt: "desc" },
      take: 5,
      select: { id: true, title: true, status: true }
    }),
    // Recent decisions
    prisma.decision.findMany({
      where: {
        tenantId,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        createdAt: { gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
      },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { id: true, title: true }
    }),
    listConventions({ tenantId, scope })
  ]);

  const identityLines = identityFacts
    .map((f) => `- ${f.key}: ${JSON.stringify(f.valueJson)}`)
    .join("\n");
  const taskLines = openTasks
    .map((t) => `- [${t.status}] ${t.title}`)
    .join("\n");
  const decisionLines = recentDecisions
    .map((d) => `- ${d.title}`)
    .join("\n");
  const conventionLines = conventions
    .map((c) => `- ${c.key}: ${c.value}`)
    .join("\n");

  const formatted_prompt = [
    identityLines && `## Actor Profile\n${identityLines}`,
    taskLines && `## Open Tasks\n${taskLines}`,
    decisionLines && `## Recent Decisions\n${decisionLines}`,
    conventionLines && `## Working Conventions\n${conventionLines}`
  ]
    .filter(Boolean)
    .join("\n\n");

  return ProfileOutputSchema.parse({
    tenantId,
    actorId,
    scope,
    identity: identityFacts.map((f) => ({ key: f.key, value: f.valueJson })),
    active_state: {
      openTasks: openTasks.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      recentDecisions: recentDecisions.map((d) => ({ id: d.id, title: d.title }))
    },
    conventions,
    formatted_prompt
  });
}
```

**`stdio.ts`** — add `brain.profile` / `brain_profile` to the tools list response so MCP
clients discover it.

### Acceptance criteria

- `brain.profile` returns in < 100ms (parallel queries, no embedding).
- `formatted_prompt` is a valid markdown string with at least identity + tasks sections
  when data exists.
- `formatted_prompt` is an empty string (not null) when no data exists yet.
- Tool appears in `tools/list` response from stdio server.
- Passes policy check with `brain.read` scope.
- Add to `TOOL_TO_SCOPE`, `McpToolNameSchema`, and stdio `tools/list`.

---

## T5 — `brain.fact_history` tool (fact mutation lifecycle)

**Inspired by:** Mem0 (`memory.history(id)` — full ADD/UPDATE/DELETE/NONE audit trail)
**Effort:** ~1–2 hours
**Risk:** Low — read-only, additive

### Problem

The `supersedesFactId` chain exists in the `facts` table but is never exposed as a tool.
There is no way for an agent or operator to ask "what is the full history of the
`team.language` fact?" even though the chain is fully recorded.

### Files to change

- `packages/contracts/src/index.ts` — add `FactHistoryInputSchema`, `FactHistoryOutputSchema`
- `services/mcp-server/src/index.ts` — add `"brain.fact_history"` to registry

### Exact changes

**`contracts/src/index.ts`:**

```typescript
export const FactHistoryInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  factKey: z.string()
});

export const FactHistoryOutputSchema = z.object({
  tenantId: z.string(),
  factKey: z.string(),
  history: z.array(z.object({
    id: z.string(),
    key: z.string(),
    valueJson: z.record(z.unknown()),
    confidence: z.number().nullable(),
    storedBy: z.string().nullable(),
    sessionRef: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    supersedesFactId: z.string().nullable()
  }))
});
```

**Handler in `buildDefaultRegistry`:**

```typescript
"brain.fact_history": async (input) => {
  const safeInput = FactHistoryInputSchema.parse(coerceScope(input, claims.sub));
  const { tenantId, factKey } = safeInput;

  // Find current (non-superseded) fact for this key
  const current = await prisma.fact.findFirst({
    where: { tenantId, key: factKey },
    orderBy: { updatedAt: "desc" },
    select: {
      id: true, key: true, valueJson: true, confidence: true,
      storedBy: true, sessionRef: true, createdAt: true, updatedAt: true,
      supersedesFactId: true
    }
  });

  if (!current) {
    return FactHistoryOutputSchema.parse({ tenantId, factKey, history: [] });
  }

  // Walk the supersedesFactId chain backwards
  const history = [current];
  let cursor = current.supersedesFactId;
  const MAX_DEPTH = 50; // guard against circular chains

  for (let i = 0; i < MAX_DEPTH && cursor; i++) {
    const ancestor = await prisma.fact.findUnique({
      where: { id: cursor },
      select: {
        id: true, key: true, valueJson: true, confidence: true,
        storedBy: true, sessionRef: true, createdAt: true, updatedAt: true,
        supersedesFactId: true
      }
    });
    if (!ancestor) break;
    history.push(ancestor);
    cursor = ancestor.supersedesFactId;
  }

  return FactHistoryOutputSchema.parse({
    tenantId,
    factKey,
    history: history.map((r) => ({
      id: r.id,
      key: r.key,
      valueJson: r.valueJson as Record<string, unknown>,
      confidence: r.confidence?.toNumber() ?? null,
      storedBy: r.storedBy,
      sessionRef: r.sessionRef,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      supersedesFactId: r.supersedesFactId
    }))
  });
}
```

**Add `"brain.fact_history": "brain.read"` to `TOOL_TO_SCOPE`.**
**Add `"brain.fact_history"` to `McpToolNameSchema` enum.**

### Acceptance criteria

- Writing `fact A`, then writing `fact B` with `supersedesFactId: A.id` returns
  `[B, A]` from `brain.fact_history` for that key.
- A key with no supersession history returns `[currentFact]` (single-item array).
- An unknown `factKey` returns `{ history: [] }`.
- Chain depth capped at 50 to prevent runaway traversal.

---

## T6 — `brain.ingest_text` tool (document → facts/decisions/tasks)

**Inspired by:** OpenMemory (PDF/DOCX/URL/audio ingestion pipeline with LLM chunking)
**Effort:** ~4–6 hours
**Risk:** Medium — introduces an LLM call on the write path; requires prompt engineering

### Problem

One Brain is 100% agent-driven. Every memory requires an agent to explicitly decide what
to write. There is no way to ingest a PRD, meeting transcript, architecture doc, or decision
log and have it become queryable structured memories.

### Files to change

- `packages/contracts/src/index.ts` — add `IngestTextInputSchema`, `IngestTextOutputSchema`
- `services/ingest-service/src/ingest.ts` (new file) — LLM extraction logic
- `services/mcp-server/src/index.ts` — add `"brain.ingest_text"` to registry

### Contracts

**`contracts/src/index.ts`:**

```typescript
export const IngestTextInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  content: z.string().max(32_000), // ~8k tokens max per call
  format: z.enum(["markdown", "plaintext", "transcript"]).default("markdown"),
  sourceRef: z.string().optional()   // e.g. "doc://prd-v3", "meeting://2026-03-15"
});

export const IngestTextOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  extracted: z.object({
    facts: z.number().int(),
    decisions: z.number().int(),
    tasks: z.number().int(),
    conventions: z.number().int()
  }),
  ids: z.object({
    facts: z.array(z.string()),
    decisions: z.array(z.string()),
    tasks: z.array(z.string())
  })
});
```

### Extraction logic (`services/ingest-service/src/ingest.ts`)

```typescript
const EXTRACTION_PROMPT = `You are extracting structured memory from a document.

For the given document, extract:
1. FACTS — durable key/value claims (e.g. tech stack, architecture choices, preferences)
2. DECISIONS — explicit decisions with rationale
3. TASKS — concrete next actions or commitments
4. CONVENTIONS — team working norms or standards

Return ONLY valid JSON in this exact shape:
{
  "facts": [{ "key": string, "value": string, "confidence": number (0-1) }],
  "decisions": [{ "title": string, "rationale": string }],
  "tasks": [{ "title": string, "status": "open" }],
  "conventions": [{ "key": string, "value": string }]
}

Rules:
- Only extract information explicitly stated in the document.
- Confidence = 1.0 for explicitly stated facts; lower for inferred.
- Return empty arrays if no items of that type are found.
- Be conservative — 5 high-quality extractions beat 20 low-quality ones.`;

export async function extractFromText(
  content: string,
  format: string
): Promise<{
  facts: Array<{ key: string; value: string; confidence: number }>;
  decisions: Array<{ title: string; rationale: string }>;
  tasks: Array<{ title: string; status: string }>;
  conventions: Array<{ key: string; value: string }>;
}> {
  const { OpenAI } = await import("openai");
  const openai = new OpenAI();
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: EXTRACTION_PROMPT },
      { role: "user", content: `Format: ${format}\n\n---\n\n${content}` }
    ],
    max_tokens: 2048,
    temperature: 0.1
  });
  const raw = response.choices[0]?.message?.content ?? "{}";
  return JSON.parse(raw);
}
```

### Handler in `buildDefaultRegistry`

```typescript
"brain.ingest_text": async (input) => {
  const safeInput = IngestTextInputSchema.parse(coerceScope(input, claims.sub));
  const { tenantId, actorId, scope, content, format, sourceRef } = safeInput;

  const extracted = await extractFromText(content, format);

  const factIds: string[] = [];
  const decisionIds: string[] = [];
  const taskIds: string[] = [];

  // Batch-upsert extracted items using existing primitives
  await Promise.all([
    ...extracted.facts.map(async (f) => {
      const id = `ingest_fact_${createHash("sha256")
        .update(`${tenantId}:${scope.scopeId}:${f.key}`)
        .digest("hex")
        .slice(0, 12)}`;
      factIds.push(id);
      await upsertFact({
        id, tenantId, key: f.key,
        valueJson: { v: f.value },
        confidence: f.confidence,
        sourceRef: sourceRef ?? "ingest",
        storedBy: actorId,
        scope
      });
    }),
    ...extracted.decisions.map(async (d) => {
      const id = `ingest_dec_${createHash("sha256")
        .update(`${tenantId}:${scope.scopeId}:${d.title}`)
        .digest("hex")
        .slice(0, 12)}`;
      decisionIds.push(id);
      await upsertDecision({
        id, tenantId, title: d.title, rationale: d.rationale,
        status: "open", storedBy: actorId, sourceRef: sourceRef ?? "ingest", scope
      });
    }),
    ...extracted.tasks.map(async (t) => {
      const id = `ingest_task_${createHash("sha256")
        .update(`${tenantId}:${scope.scopeId}:${t.title}`)
        .digest("hex")
        .slice(0, 12)}`;
      taskIds.push(id);
      await upsertTask({
        id, tenantId, title: t.title, status: t.status,
        storedBy: actorId, sourceRef: sourceRef ?? "ingest", scope
      });
    })
  ]);

  return IngestTextOutputSchema.parse({
    tenantId, actorId, scope,
    extracted: {
      facts: factIds.length,
      decisions: decisionIds.length,
      tasks: taskIds.length,
      conventions: extracted.conventions.length
    },
    ids: { facts: factIds, decisions: decisionIds, tasks: taskIds }
  });
}
```

**Add `"brain.ingest_text": "brain.write"` to `TOOL_TO_SCOPE`.**
**Add `"brain.ingest_text"` to `McpToolNameSchema` enum.**

### Acceptance criteria

- Ingesting a markdown PRD with 3 explicit tech choices produces ≥ 3 facts.
- Ingesting a meeting transcript with "we decided to use Postgres" produces ≥ 1 decision.
- Ingesting empty string returns `extracted: { facts:0, decisions:0, tasks:0, conventions:0 }`.
- All produced IDs are stable — ingesting the same document twice does not duplicate entries
  (IDs are deterministic hashes of tenant + scope + key/title).
- Content longer than `max(32_000)` is rejected at schema validation with a clear message.
- If OpenAI is unavailable, returns a `TEMPORARY_UNAVAILABLE` error (no silent degradation).

---

## Implementation Order

| Task | Estimated effort | Blocks anything? | Go first? |
|---|---|---|---|
| T1 — `validUntil` WHERE clause | 30 min | No | Yes — merge immediately |
| T2 — Type-differentiated recency | 1–2 h | No | Yes — merge immediately |
| T5 — `brain.fact_history` | 1–2 h | No | Yes — low risk read tool |
| T4 — `brain.profile` | 2–3 h | No | Next sprint |
| T3 — Auto-conflict resolution | 3–4 h | T1 should land first | Next sprint |
| T6 — `brain.ingest_text` | 4–6 h | T3 nice-to-have | Later sprint |

T1, T2, and T5 can be done in a single sitting with zero product risk.
T3 and T4 can be paired in one sprint.
T6 is a standalone capability expansion for a later sprint.
