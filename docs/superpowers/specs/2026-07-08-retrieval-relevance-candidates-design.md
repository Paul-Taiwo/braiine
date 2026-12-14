# Retrieval Rework: Relevance-Aware Candidate Selection

Date: 2026-07-08
Status: Approved (Approach A) — events deferred

## Problem

`buildStructuredHits` (services/memory-core/src/retrieval.ts) selects candidates by
**recency only** — top `max(limit*3, 30)` rows per table ordered by `updatedAt` — then
scores them in JS. A relevant-but-old item outside that window is never scored, so it is
unretrievable via the structured path (which is what feeds context packets).

- **Facts** are partly saved by the vector (semantic) and BM25 (keyword/tsvector) paths.
- **Decisions and tasks** have **no keyword path** (no `search_tsv`; BM25 covers only
  facts) and only recency + vector — so an old decision/task that keyword-matches the
  task but embeds weakly is missed.

And it is not measurable: `m3_runner` defines `requiredFactIds` on gold cases but never
checks it; the gold cases leave it empty. There is no recall gate.

## Goals

1. Relevant items are retrieved regardless of age, index-backed (no sequential scans).
2. Provable: a recall gate over a gold set that includes deliberately-old relevant items.
3. No latency regression (the existing p95 gate must stay green).

## Non-goals / deferred

- **Events / `fetchTimeline`**: its `payload_json::text ILIKE '%q%'` is an unindexable
  full scan on the busiest table. Real at-scale issue (latency), but a different table and
  failure mode; deferred to a follow-up (would add an `event_log` tsvector).
- Retrieval scoring weights are unchanged — this is about *candidate selection*, not ranking.

## Design (measurement-first)

### Part 1 — Make recall measurable (land first)

- **Gold-seed module** (`eval_harness/src/gold_seed.ts`): idempotent raw-SQL seed (pattern
  from `speed-large-runner.ts`) that inserts a fixed set of facts/decisions/tasks into
  `tenant-demo`. Some rows are **backdated ~180 days** (`created_at`/`updated_at`) with
  content that matches specific gold-case tasks. Deterministic ids (e.g. `goldseed-fact-old-1`).
- **`m3_runner`**: call the seed at the start of `runM3Evaluation`; then, per gold case,
  compute recall = |requiredFactIds ∩ packet item ids| / |requiredFactIds| (recall = 1 when
  a case lists none). Aggregate; add a **`recall` gate** to the GO/NO-GO (threshold: every
  required item retrieved across the suite, i.e. aggregate recall === 1.0).
- **`gold_suite_v1.json`**: add cases whose `requiredFactIds` reference seeded items,
  **including the backdated ones**, so pre-rework recall is < 1.0.

### Part 2 — The rework

- **Migration**: add `search_tsv` GENERATED tsvector column + GIN index to `decisions` and
  `tasks`, mirroring facts (`to_tsvector('english', <title/rationale or title/status>)`).
  Declared `Unsupported("tsvector")?` in schema.prisma so Prisma treats it as non-drift.
- **`buildStructuredHits`**: per type, candidates become the **union of**
  - a *recency slice* — current top-N by `updatedAt` (preserves recent working context), and
  - a *relevance slice* — top-N by `ts_rank(search_tsv, websearch_to_tsquery('english', query))`
    where `search_tsv @@ websearch_to_tsquery(...)` (index-backed, age-independent),
  deduped by id. Existing JS scoring (lexical/recency/provenance/confidence) is unchanged.
  Facts already have `search_tsv`; decisions/tasks get it from the migration.

### Part 3 — Prove it

Run `pnpm m3:eval`: the `recall` gate is **red before** Part 2 and **green after**; the
p95 latency gate stays green (GIN-indexed relevance slice, not a scan).

## Components / files

- `packages/db/prisma/schema.prisma` + migration — `search_tsv` on decisions/tasks.
- `services/memory-core/src/retrieval.ts` — union candidate selection in `buildStructuredHits`.
- `eval_harness/src/gold_seed.ts` (new) — deterministic seed incl. backdated rows.
- `eval_harness/src/m3_runner.ts` — seed call + recall metric + `recall` gate.
- `eval_harness/datasets/gold_suite_v1.json` — gold cases with `requiredFactIds`.

## Testing

- Memory-core integration test: seed one relevant fact/decision/task each, backdate them
  far past the recency window, assert `hybridRetrieve`/`compileCandidateSet` returns them
  for a keyword-matching query.
- `m3:eval` recall gate: demonstrably red pre-rework, green post-rework; p95 within gate.

## Risks

- `search_tsv` on decisions/tasks adds a generated column + GIN index (write-side cost).
  Acceptable — same pattern already in production for facts/entities.
- The union widens candidate sets; capped per slice (top-N each) so scoring cost stays bounded.
