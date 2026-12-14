# Phase 3 — Cross-Entity Graph Traversal + Hybrid Retrieval

**Status:** Draft  
**Depends on:** Phase 1 (mcp-server session capture), Phase 2 (temporal graph wired)  
**Branch:** feat/phase3-graph (not started)

---

## Goal

Make retrieval state-of-the-art. Right now retrieval is semantic-only (vector cosine similarity). Phase 3 adds:

1. **Code-specific entity types** — files, functions, PRs, ADRs as first-class graph nodes
2. **Cross-entity edges** — decision → affects → file, PR → closes → task, fact → derived_from → event
3. **Graph traversal at query time** — follow edges to surface related context the vector search missed
4. **Hybrid scoring** — semantic + BM25 + graph proximity combined into one ranked result

Target: match Graphiti's +18.5% accuracy gain from arXiv:2501.13956.

---

## What Exists Today (Reuse)

| Existing | Used for |
|---|---|
| `Entity` model (`entityType`, `name`, `attrsJson`) | Already the node store — extend with code entity types |
| `EventLink` model (`linkType`, `targetRef`, `linkedEventId`) | Already the edge store — add typed cross-entity edges |
| `VectorRecord` model | Vector search — keep, add BM25 on top |
| `Fact.supersedesFactId` / `linkKind` | Fact-to-fact edges — already wired in Phase 2 |
| `brain.fact_lineage` tool | Provenance traversal — already built |

---

## Step 1 — Code Entity Types (Schema Extension)

Add typed code entities to the `Entity` model. No migration needed — `entityType` is already a free string. Just establish the canonical type names and `attrsJson` shapes.

**Canonical entity types:**

```ts
type CodeEntityType =
  | "file"        // attrsJson: { path, language, linesOfCode }
  | "function"    // attrsJson: { file, name, signature, startLine, endLine }
  | "pr"          // attrsJson: { number, title, url, state, mergedAt }
  | "adr"         // attrsJson: { title, status, decidedAt, path }
  | "package"     // attrsJson: { name, version, ecosystem }
  | "service"     // attrsJson: { name, url, technology }
```

**Where entities come from:**
- `brain.ingest_text` — LLM extraction adds entity detection (files, functions mentioned in text)
- `brain.upsert_fact` — if fact `category = "code"`, auto-create entity for referenced file/function
- Future: GitHub webhook integration → creates PR + file entities automatically

**New tool:** `brain.upsert_entity`
```ts
{
  tenantId: string
  id: string
  entityType: CodeEntityType
  name: string
  attrs: Record<string, unknown>
  scope: Scope
}
```

---

## Step 2 — Cross-Entity Edges (Graph Schema)

The `EventLink` model is already an edge store but it's event-scoped. Add a dedicated `EntityEdge` table for typed, durable edges between entities.

**New Prisma model:**
```prisma
model EntityEdge {
  id          String   @id
  tenantId    String   @map("tenant_id")
  fromId      String   @map("from_id")     // Entity.id or Fact.id or Decision.id
  fromType    String   @map("from_type")   // "entity" | "fact" | "decision" | "task"
  toId        String   @map("to_id")
  toType      String   @map("to_type")
  edgeKind    String   @map("edge_kind")   // see EdgeKind below
  weight      Float    @default(1.0)
  metaJson    Json     @default("{}") @map("meta_json")
  createdAt   DateTime @default(now()) @map("created_at")

  @@index([tenantId, fromId, edgeKind])
  @@index([tenantId, toId, edgeKind])
  @@map("entity_edges")
}
```

**Canonical edge kinds:**
```
decision  → affects    → entity (file/service)
decision  → closes     → task
fact      → derived_from → event
fact      → mentions   → entity
pr        → modifies   → file
pr        → closes     → task
function  → calls      → function
file      → imports    → file
adr       → supersedes → adr
```

**New tool:** `brain.upsert_edge`
```ts
{
  tenantId: string
  fromId: string; fromType: string
  toId: string;   toType: string
  edgeKind: string
  weight?: number
}
```

---

## Step 3 — Graph Traversal at Query Time

Extend `brain.search` with a `traversal` option. When set, after the initial vector hits, follow edges up to `depth` hops and merge results.

**New search flow:**
```
1. Vector search → top K hits (semantic)
2. BM25 search   → top K hits (keyword)
3. For each hit: follow EntityEdge outbound/inbound up to depth hops
4. Score merged set: semantic_score * 0.5 + bm25_score * 0.3 + graph_proximity * 0.2
5. Re-rank, dedupe, return top N
```

**API change to `brain.search`:**
```ts
// New optional field:
traversal?: {
  depth: number        // max hops (default 2)
  edgeKinds?: string[] // filter to specific edge types
  maxNodes?: number    // cap traversal expansion (default 50)
}
```

**BM25 implementation:**
- Add `tsvector` column to `facts`, `decisions`, `tasks`, `entities`
- Postgres full-text search with `ts_rank`
- Index: `GIN(to_tsvector('english', key || ' ' || value_text))`

---

## Step 4 — EXTRACTION_PROMPT Entity Extraction

Extend the ingest LLM prompt to extract entities and edges alongside facts.

```
"entities": [{ "type": "file"|"function"|"pr"|"service", "name": string, "attrs": {} }],
"edges": [{ "from": string (entity name), "to": string (entity name), "kind": string }]
```

Auto-create `Entity` + `EntityEdge` records after extraction. No manual `brain.upsert_entity` calls needed for most content.

---

## Step 5 — `brain.context_packet` Graph Enrichment

After assembling the context packet, do a single-hop graph expansion: for each fact/decision in the packet, follow `mentions` and `affects` edges to pull in related entities. Include them in the packet under `relatedEntities`.

---

## Acceptance Criteria

1. `brain.upsert_entity` creates entities with typed attrs
2. `brain.upsert_edge` creates typed edges between any two nodes
3. `brain.search` with `traversal: { depth: 2 }` returns results not in top-K semantic hits but reachable via edges
4. `brain.ingest_text` auto-creates entities and edges from extracted content
5. `brain.context_packet` includes `relatedEntities` from 1-hop graph expansion
6. BM25 + semantic hybrid scoring measurably outperforms semantic-only on test queries

---

## Build Order

1. `EntityEdge` migration + `brain.upsert_edge` tool
2. `brain.upsert_entity` tool (typed attrs schema)
3. BM25 tsvector columns + Postgres GIN indexes
4. Graph traversal in `brain.search` (`traversal` option)
5. Entity extraction in `EXTRACTION_PROMPT` + auto-create on ingest
6. `brain.context_packet` graph enrichment
7. Eval harness: add Phase 3 eval cases (graph traversal finds what vector missed)

---

## What Does NOT Change

- `Fact`, `Decision`, `Task` models — untouched
- `brain.upsert_fact` / `brain.record_decision` / `brain.record_task` — untouched
- Temporal validity windows (Phase 2) — untouched
- `mcp-server` session-capture pipeline — untouched
