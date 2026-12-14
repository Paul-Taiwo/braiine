# Source Connectors (N7) — System Design

Date: 2026-07-10
Owner: Paul Taiwo
Status: Draft for review (brainstormed 2026-07-10)
Supersedes: the "Connectors / passive ingestion (N7)" deferral in `docs/planning/PLATFORM_API_PLAN.md:304`

---

## Problem

Everything in the brain today arrives through an agent session (explicit `brain_*` writes, auto-capture hooks) or a manual upload. Context that lives in external systems — Notion PRDs, repo docs, chat decisions — never reaches the brain unless someone pastes it. Users need to connect external data sources and have the brain stay current with them.

This is a **system**, not a feature: a connector platform where each source (Notion, GitHub, Slack, Drive, …) is an adapter plugged into one shared pipeline. Adding source #5 must be adapter work, not architecture work.

## Goals

- A source-agnostic connector platform: credentials, selection, sync, provenance, scheduling, and observability are shared; per-source code is confined to a small adapter interface.
- Adapter #1: **Notion** (OAuth, page/database picker, real-time webhooks, block→markdown normalization).
- Synced content is retrievable by `brain_search` on day one, with provenance that distinguishes it from agent-recorded knowledge.
- SyncRoots are countable and sync frequency is a policy value — both slot into pricing v2 tiers without billing rework.

## Non-goals (v1)

- Adapters beyond Notion (GitHub docs is adapter #2, spec'd here only as an interface check).
- Inbound push API for arbitrary third parties to write into the brain (future; the normalized-document pipeline is designed so this can be added as "just another adapter" later).
- Adapter marketplace / third-party adapters.
- Bidirectional sync (writing back to sources).
- Slack/conversational sources (the noise/PII model needs its own design round).

---

## Core abstractions

### Connector (adapter interface)

A registered source *type*. Pure code, no per-tenant state. Each adapter implements:

```ts
interface ConnectorAdapter {
  readonly kind: string;                    // "notion" | "github" | ...
  // OAuth / token acquisition — returns credentials to store encrypted
  buildAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<ConnectorCredentials>;
  // What can be synced (drives the picker UI)
  listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]>;
  // Enumerate syncable units under a root, with source revision markers
  fetchTree(creds: ConnectorCredentials, root: SyncRootRef): Promise<SourceUnit[]>;
  // Fetch + normalize one unit to markdown/text
  fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument>;
  // Change feed (optional per source)
  verifyWebhook(headers: Record<string, string>, rawBody: string): boolean;
  parseWebhookEvent(payload: unknown): SourceChangeEvent[];
}
```

`SourceUnit` carries `{ externalId, title, revision, parentExternalId, url }` — `revision` (e.g. Notion `last_edited_time`, GitHub blob sha) is what makes every sync operation idempotent.

### Connection

An authorized instance of a connector, owned by exactly one workspace (tenant).

- Created by any user on their personal workspace; **owner/admin only** on org workspaces (mirrors `enforceWritePermission`'s admin-gated org writes).
- Credentials encrypted at rest with the existing `infra/crypto.ts` encrypt (same treatment as OAuth account tokens).
- Statuses: `active`, `auth_error` (token revoked/expired — surfaced in dashboard, sync paused), `disconnected`.

### SyncRoot

A user-selected scope inside a connection: one Notion top-level page or database (children included). Chosen in a picker after OAuth.

- The unit of consent and the poisoning firewall: nothing outside selected roots is ever fetched.
- The countable unit for pricing ("sources").
- Delete a root → its synced artifacts are tombstoned (soft-deleted), not orphaned.

### SyncedDocument → Artifact

The platform's normalized landing shape. Each source unit becomes an **Artifact** (`artifactType: "doc"`) inside a `KnowledgeFolder` tree (`folderKind: "connector"`), mirroring the source hierarchy — the exact pattern the GitHub skills import already uses (folders from tree + `createArtifact` per file). `createArtifact` chunks + embeds into `vector_records`, so `brain_search` surfaces connector content with **zero retrieval changes**.

New columns on Artifact (or a join table — implementation plan decides): `connectionId`, `syncRootId`, `externalId`, `externalRevision`, `externalUrl`, `syncedAt`, `deletedAt` (tombstone).

### SyncRun

One execution of the pipeline for a root: `kind: initial | webhook | reconcile | manual`, status, unit counts (created/updated/deleted/skipped/failed), started/finished, error detail. Listed in the dashboard per connection — this is the user's answer to "is my stuff in there?"

---

## The pipeline: one operation, three triggers

Everything converges on one idempotent operation: **`syncRoot(connection, root)` — bring this root to source-truth.**

```
trigger ──▶ enqueue SyncRun ──▶ worker:
              fetchTree(root)                        # units + revisions
              diff vs stored externalId/revision     # changed / new / gone
              for changed+new: fetchContent → upsert Artifact (chunk+embed)
              for gone: tombstone Artifact
              record SyncRun counts
```

Triggers:
1. **Initial import** — on root selection.
2. **Webhook event** — generic receiver `POST /connectors/webhooks/:kind`; adapter verifies signature, maps payload to affected roots, enqueues a scoped SyncRun. Real-time by default (Paul's call, 2026-07-10) — and because webhook payloads reference pages rather than carrying content, the webhook path *is* a narrow `syncRoot` anyway.
3. **Reconciliation sweep** — scheduled (daily) full `syncRoot` per active root, because webhooks get missed. Also the downgrade path: sync frequency per tier is just this schedule when a source has no webhooks (and Qontext's daily/hourly/real-time ladder if we ever price frequency).

Jobs run on **BullMQ** (queue `connector-sync`), joining the existing `document-upload` queue in the ingest worker. Per-connection concurrency 1 (avoids source rate-limit blowups); adapter-level rate limiting (Notion: 3 req/s average) handled inside the adapter with retry/backoff; BullMQ retries with exponential backoff, dead-letter after N attempts → SyncRun `failed` with reason.

### Deployment prerequisite: the worker becomes a real service

The ingest worker (`services/ingest-service/src/worker.ts`: BullMQ upload worker + projection sweep) currently only runs in local dev — no Railway service exists for it. This design makes it a deployed Railway service (Dockerfile + railway.toml + start script + health endpoint). The webhook receiver lives in platform-api (public URL already exists); sync jobs execute in the worker.

---

## Trust and provenance

Connector content is *evidence*, not *belief*. Concretely:

- Artifacts carry `sourceRef: "source://<kind>/<externalId>"` (extends the existing `ingest://text`, `artifact://<id>` convention) plus `externalUrl` for click-through, and `storedBy: "connection:<id>"` — never a human actor id.
- **LLM extraction** (`extractFromText`) runs on synced documents per root as an opt-in flag (`extractFacts: boolean`, default **off** in v1). When on, extracted facts get **confidence capped at 0.6**. Because `upsertFact` already rejects lower-confidence writes to the same key, an agent-recorded fact (typical confidence ≥0.8) always beats a synced page — this is the PRD's "poisoning from external connectors" risk, answered mechanically.
- Retrieval citations for connector chunks resolve to the external URL, so an agent can say "per your Notion PRD (link)".

## Tenancy, permissions, retrieval

- Connection and all synced data live in one tenant; org connections feed the org brain that members already retrieve from (pull-from-org / write-to-personal routing is unaffected — connector writes are *system* writes to the owning tenant, not member writes).
- Org connections: create/modify/delete requires `owner`/`admin` membership (same check pattern as `TenantsService` role guards).
- Retrieval: connector artifacts flow through `hybridSearch` via `vector_records` like uploads do today. Known cosmetic issue, unchanged by this design: artifact chunks are typed `"event"` in search hits (memory-core `scoring.ts` fallback bucket); a `"document"` hit type is a nice-to-have follow-up, not part of this system.
- Credit interplay (pricing v2): syncs are **writes → unmetered**, retrievals of connector content are metered like any retrieval. No changes to the billing package.

## Pricing hook (config only in v1)

- SyncRoot count per workspace: **Base 3, Team 10** (constants in `@one-brain/billing` `PLAN_LIMITS`, enforced at root creation like the seat cap). Trial gets Team limits, consistent with trial = Team-level.
- Sync frequency by tier: deferred — real-time for everyone in v1 (webhooks cost nothing extra); the reconciliation schedule field is where tiering lands if ever needed.

## Adapter #1: Notion

- **Auth:** Notion public OAuth integration (`client_id`/`client_secret` env), token stored encrypted per connection. Notion's own "share pages with integration" step is the outer consent boundary; the SyncRoot picker narrows within it.
- **listRoots:** Notion `search` API filtered to top-level pages + databases the integration can see.
- **fetchTree:** recursive block-children / database-query walk under each root; `revision = last_edited_time`; child pages become child units (folder tree mirrors page nesting).
- **fetchContent:** blocks → markdown (headings, lists, tables, toggles flattened, code blocks preserved; embeds/files recorded as links, not fetched in v1). Database rows render as markdown tables or per-row documents above a row-count threshold — implementation plan decides the threshold.
- **Webhooks:** Notion webhook subscription (verification token handshake, signature check in `verifyWebhook`); events map `page_id → containing SyncRoot`; unmatched events are dropped.
- **Rate limits:** ~3 req/s average — adapter throttles; initial imports of large trees may take minutes → SyncRun progress makes this visible instead of mysterious.

## Adapter #2 (interface check only): GitHub docs

Not built in v1, but the interface must make it obviously easy: `listRoots` = repos (existing `GITHUB_IMPORT_TOKEN` / parse+Trees API code from `SkillImportService` refactors into the adapter), `fetchTree` = Trees API with path filters, `revision` = blob sha, webhook = GitHub push webhook. If the ConnectorAdapter interface can't absorb this cleanly, the interface is wrong.

## Dashboard (v1 minimum)

Connections page in the web app: connect Notion (OAuth) → pick roots → see per-connection status, last sync time, SyncRun history with counts/errors, re-auth button on `auth_error`, disconnect (with "tombstone synced content" confirmation). Synced content itself appears in the existing Knowledge tree under connector folders.

## Error handling

- Source API failures: retry with backoff inside the SyncRun; run fails visibly after exhaustion, next reconcile self-heals.
- Revoked tokens: connection → `auth_error`, syncs pause, dashboard prompts re-auth. No data is deleted.
- Oversized units (page > extraction limits): unit skipped and counted in SyncRun `skipped` with reason — never silently dropped.
- Webhook floods (bulk edits): SyncRuns per root are deduplicated in-queue (BullMQ job id = `root:<id>` while pending), so a storm of events collapses into one sync.

## Testing strategy

- Adapter interface conformance suite: a fake in-memory adapter exercises the full platform pipeline (import, delta, delete/tombstone, reconcile, webhook dedupe) with no network — the platform's contract tests.
- Notion adapter: unit tests on block→markdown normalization and webhook signature/payload parsing against recorded fixtures; a thin integration test hitting a real test workspace, skip-if-no-token (repo convention for infra-gated tests).
- Sync engine: DB-backed tests (existing `migrate_up.sh` + Vitest pattern) for revision diffing, idempotent re-runs, tombstoning, root-cap enforcement.
- E2E: OAuth flow mocked at the adapter seam; picker → initial import → artifact + vector rows exist → `brain_search` returns the synced content with `source://notion/...` provenance.

## Decisions made in brainstorm (2026-07-10)

1. This is a **connector platform**, Notion is adapter #1 — Paul, explicitly ("we are designing a system here").
2. Real-time webhooks as the default sync model (initial import + reconcile sweep are architectural necessities regardless).
3. Sync scope: user picks roots (pages/databases) in a picker; nothing outside selections is fetched.
4. Connections are workspace-scoped; org connections admin-gated.

## Open questions (for the implementation plan, not blockers)

- Artifact schema: new columns vs. a `SyncedDocument` join table referencing artifacts.
- Notion database rendering threshold (table vs per-row documents).
- Whether `extractFacts` opt-in lives per-root or per-connection.
- Worker service topology: extend the existing ingest worker service vs. a dedicated connector worker (leaning: one worker service, two queues).
