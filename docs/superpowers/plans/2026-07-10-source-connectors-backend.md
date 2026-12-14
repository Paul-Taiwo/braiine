# Source Connectors (N7) Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the connector platform per `docs/superpowers/specs/2026-07-10-source-connectors-design.md` — adapter interface, sync engine, worker deployment, platform-api connections module, webhook receiver — with Notion as adapter #1.

**Architecture:** A new `@one-brain/connectors` package holds the source-agnostic `ConnectorAdapter` interface, the registry, a `FakeAdapter` for contract tests, and the Notion adapter. The sync engine lives in `@one-brain/ingest-service` (it composes `createArtifact`/embedding, which live there) and runs on a new BullMQ queue in the existing worker process, which this plan turns into a deployed Railway service. platform-api gains a `connectors` module (OAuth, connections/roots CRUD, runs, manual sync, webhook receiver). Synced content lands as Artifacts under `folderKind: "connector"` folders via a `SyncedDocument` join table — retrieval works with zero changes.

**Tech Stack:** TypeScript ESM (`.js` imports), Prisma via `@one-brain/db`, BullMQ + ioredis, NestJS (platform-api), Vitest colocated tests, Notion REST API (`Notion-Version: 2025-09-03`).

## Global Constraints

- From the spec, verbatim: SyncRoot caps **Base 3, Team 10, Trial 10** (constants in `@one-brain/billing` `PLAN_LIMITS`); extraction **opt-in per root, default off, confidence capped at 0.6**; provenance `sourceRef: "source://<kind>/<externalId>"`, `storedBy: "connection:<id>"`; org connections **owner/admin only**; deletes tombstone, never orphan; per-connection sync concurrency 1; webhook floods dedupe via queue job id `root:<id>`.
- Notion facts (verified 2026-07-10, developers.notion.com/reference/webhooks): subscriptions are created in the **integration dashboard UI** (not API); verification token arrives as a one-time POST `{"verification_token": "..."}` and must be pasted into the dashboard; every delivery signs the **raw body** with `X-Notion-Signature: sha256=<hex HMAC-SHA256(body, verification_token)>`; payloads carry entity **IDs only** (content is fetched via API); OAuth token exchange is `POST https://api.notion.com/v1/oauth/token` with HTTP Basic `client_id:client_secret`; use `Notion-Version: 2025-09-03`.
- Prisma migrations via `prisma migrate dev` only — never hand-write migration.sql.
- No `Co-Authored-By` trailer in commits.
- Test invocation: root-hoisted bins with CI env — `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET=dev-secret node_modules/.bin/vitest run <path>`. DB-backed tests use the `beforeAll` + `execSync("bash scripts/migrate_up.sh")` pattern (see `packages/billing/src/entitlements.test.ts`). Redis-backed tests skip when Redis is unreachable (probe at module top level, not in `beforeAll`).
- ESM `.js` import extensions everywhere; env via `process.env` with small throwing helpers; new packages mirror `packages/billing/package.json` scaffold.
- **Branching:** this work depends on `@one-brain/billing` (PR #58, not yet on develop). Create `feat/source-connectors` FROM `feat/pricing-v2-enforcement` (stacked). Open the PR with base `feat/pricing-v2-enforcement`; retarget to `develop` after #58 merges.
- Repo: `/Users/paul/Documents/Project/one_brain`.

---

### Task 0: Branch + manual prerequisites (no code)

**Files:** none.

- [ ] **Step 1: Create the branch**

```bash
cd /Users/paul/Documents/Project/one_brain
git checkout feat/pricing-v2-enforcement
git checkout -b feat/source-connectors
```

- [ ] **Step 2: Record Paul's manual checklist** (implementation can proceed without these; OAuth/webhooks just won't work live until done):
  1. Create a **public** Notion integration at https://app.notion.com/developers → note `client_id`/`client_secret`; set redirect URI to `https://<platform-api-domain>/connectors/notion/callback` (plus `http://localhost:4010/connectors/notion/callback` for dev).
  2. After the worker + webhook endpoint deploy: in the integration dashboard **Webhooks** tab, create a subscription pointing at `https://<platform-api-domain>/connectors/webhooks/notion`, catch the one-time `verification_token` from platform-api logs (Task 8 logs it), paste it into the dashboard **Verify** dialog, then set it as `NOTION_WEBHOOK_VERIFICATION_TOKEN` on Railway.
  3. Env vars (Railway platform-api + worker, and local `.env`): `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI`, `NOTION_WEBHOOK_VERIFICATION_TOKEN`.

---

### Task 1: Schema — Connection, SyncRoot, SyncRun, SyncedDocument + source-root caps

**Files:**
- Modify: `packages/db/prisma/schema.prisma` (append models; add relations to `Tenant`)
- Modify: `packages/billing/src/plans.ts` (add `sourceRoots` to `PlanLimits`)
- Test: `packages/billing/src/plans.test.ts` (extend)
- Generated: migration via `prisma migrate dev`

**Interfaces:**
- Produces Prisma models (exact names): `Connection`, `SyncRoot`, `SyncRun`, `SyncedDocument` (client accessors `prisma.connection`, `prisma.syncRoot`, `prisma.syncRun`, `prisma.syncedDocument`).
- Produces `PLAN_LIMITS.<tier>.sourceRoots: number` — base 3, team 10, trial 10.

- [ ] **Step 1: Extend the failing plans test** — in `packages/billing/src/plans.test.ts`, change the "encodes the ratified limits" expectations to include `sourceRoots`:

```ts
    expect(PLAN_LIMITS.base).toEqual({ monthlyCredits: 10_000, maxSeats: 1, sourceRoots: 3 });
    expect(PLAN_LIMITS.team).toEqual({ monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 });
    expect(PLAN_LIMITS.trial).toEqual({ monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 });
```

- [ ] **Step 2: Run to verify it fails**

Run: `node_modules/.bin/vitest run packages/billing/src/plans.test.ts`
Expected: FAIL — objects don't match (no `sourceRoots`).

- [ ] **Step 3: Implement** — in `packages/billing/src/plans.ts` extend the interface and constants:

```ts
export interface PlanLimits {
  monthlyCredits: number;
  maxSeats: number;
  sourceRoots: number;
}

export const PLAN_LIMITS: Record<PaidTier | "trial", PlanLimits> = {
  base: { monthlyCredits: 10_000, maxSeats: 1, sourceRoots: 3 },
  team: { monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 },
  trial: { monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 }
};
```

- [ ] **Step 4: Run to verify it passes** — same command. Expected: PASS.

- [ ] **Step 5: Add the Prisma models** — append to `packages/db/prisma/schema.prisma` (and add the four back-relations `connections Connection[]`, `syncRoots SyncRoot[]`, `syncRuns SyncRun[]`, `syncedDocuments SyncedDocument[]` inside `model Tenant`):

```prisma
model Connection {
  id                   String    @id
  tenantId             String    @map("tenant_id")
  kind                 String
  status               String    @default("active") // active | auth_error | disconnected
  credentialsEncrypted String    @map("credentials_encrypted")
  externalWorkspaceId  String?   @map("external_workspace_id")
  externalWorkspaceName String?  @map("external_workspace_name")
  createdBy            String    @map("created_by")
  createdAt            DateTime  @default(now()) @map("created_at")
  updatedAt            DateTime  @default(now()) @updatedAt @map("updated_at")

  tenant    Tenant           @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  syncRoots SyncRoot[]
  syncRuns  SyncRun[]

  @@index([tenantId, kind], map: "idx_connections_tenant_kind")
  @@index([kind, externalWorkspaceId], map: "idx_connections_kind_workspace")
  @@map("connections")
}

model SyncRoot {
  id             String    @id
  tenantId       String    @map("tenant_id")
  connectionId   String    @map("connection_id")
  externalId     String    @map("external_id")
  title          String
  rootType       String    @map("root_type") // page | database | repo | channel...
  extractFacts   Boolean   @default(false) @map("extract_facts")
  folderId       String?   @map("folder_id")
  lastSyncedAt   DateTime? @map("last_synced_at")
  deletedAt      DateTime? @map("deleted_at")
  createdAt      DateTime  @default(now()) @map("created_at")

  tenant     Tenant           @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  connection Connection       @relation(fields: [connectionId], references: [id], onDelete: Cascade)
  documents  SyncedDocument[]
  runs       SyncRun[]

  @@unique([connectionId, externalId], map: "uq_sync_roots_connection_external")
  @@index([tenantId], map: "idx_sync_roots_tenant")
  @@map("sync_roots")
}

model SyncRun {
  id           String    @id
  tenantId     String    @map("tenant_id")
  connectionId String    @map("connection_id")
  syncRootId   String?   @map("sync_root_id")
  kind         String // initial | webhook | reconcile | manual
  status       String    @default("running") // running | done | failed
  createdCount Int       @default(0) @map("created_count")
  updatedCount Int       @default(0) @map("updated_count")
  deletedCount Int       @default(0) @map("deleted_count")
  skippedCount Int       @default(0) @map("skipped_count")
  errorMessage String?   @map("error_message")
  startedAt    DateTime  @default(now()) @map("started_at")
  finishedAt   DateTime? @map("finished_at")

  tenant     Tenant     @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  connection Connection @relation(fields: [connectionId], references: [id], onDelete: Cascade)
  syncRoot   SyncRoot?  @relation(fields: [syncRootId], references: [id], onDelete: SetNull)

  @@index([tenantId, connectionId, startedAt(sort: Desc)], map: "idx_sync_runs_tenant_connection")
  @@map("sync_runs")
}

model SyncedDocument {
  id               String    @id
  tenantId         String    @map("tenant_id")
  syncRootId       String    @map("sync_root_id")
  externalId       String    @map("external_id")
  externalRevision String    @map("external_revision")
  externalUrl      String?   @map("external_url")
  artifactId       String    @map("artifact_id")
  syncedAt         DateTime  @default(now()) @map("synced_at")
  deletedAt        DateTime? @map("deleted_at")

  tenant   Tenant   @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  syncRoot SyncRoot @relation(fields: [syncRootId], references: [id], onDelete: Cascade)

  @@unique([syncRootId, externalId], map: "uq_synced_documents_root_external")
  @@index([tenantId, externalId], map: "idx_synced_documents_tenant_external")
  @@map("synced_documents")
}
```

- [ ] **Step 6: Generate the migration**

Run: `cd packages/db && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" pnpm prisma migrate dev --name source_connectors && cd ../..`
Expected: new `*_source_connectors/` migration folder; client regenerated.

- [ ] **Step 7: Commit**

```bash
git add packages/db/prisma packages/billing
git commit -m "feat(connectors): connection/sync-root/sync-run/synced-document models, source-root plan limits"
```

---

### Task 2: `@one-brain/connectors` package — adapter interface, registry, FakeAdapter

**Files:**
- Create: `packages/connectors/package.json`, `packages/connectors/tsconfig.json`
- Create: `packages/connectors/src/index.ts`
- Create: `packages/connectors/src/types.ts`
- Create: `packages/connectors/src/registry.ts`
- Create: `packages/connectors/src/fake/fake-adapter.ts`
- Test: `packages/connectors/src/registry.test.ts`

**Interfaces (produced — every later task consumes these exact names):**

```ts
export interface ConnectorCredentials { accessToken: string; [k: string]: unknown }
export interface RootCandidate { externalId: string; title: string; rootType: string; url?: string }
export interface SourceUnit {
  externalId: string; title: string; revision: string;
  parentExternalId: string | null; url?: string;
}
export interface NormalizedDocument { title: string; markdown: string; url?: string }
export interface SourceChangeEvent { externalWorkspaceId: string; entityExternalId: string }
export interface ConnectorAdapter {
  readonly kind: string;
  buildAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<{ credentials: ConnectorCredentials; externalWorkspaceId: string; externalWorkspaceName: string }>;
  listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]>;
  fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]>;
  fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument>;
  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean;
  parseWebhookEvents(payload: unknown): SourceChangeEvent[];
}
export function registerAdapter(adapter: ConnectorAdapter): void
export function getAdapter(kind: string): ConnectorAdapter        // throws UnknownConnectorError
export function listAdapters(): string[]
export class UnknownConnectorError extends Error
export class FakeAdapter implements ConnectorAdapter              // kind: "fake"
```

- [ ] **Step 1: Scaffold** — `packages/connectors/package.json` (mirror `packages/billing`, name `@one-brain/connectors`, no dependencies beyond none — pure TS; add `"@one-brain/db": "workspace:*"` ONLY if needed later — it is not; keep this package network/db-free), `tsconfig.json` identical to `packages/billing/tsconfig.json`. Run `pnpm install`.

- [ ] **Step 2: Write the failing registry test** — `packages/connectors/src/registry.test.ts`:

```ts
import { beforeEach, describe, expect, it } from "vitest";
import { registerAdapter, getAdapter, listAdapters, clearAdapters, UnknownConnectorError } from "./registry.js";
import { FakeAdapter } from "./fake/fake-adapter.js";

describe("connector registry", () => {
  beforeEach(() => clearAdapters());

  it("registers and resolves an adapter by kind", () => {
    const fake = new FakeAdapter();
    registerAdapter(fake);
    expect(getAdapter("fake")).toBe(fake);
    expect(listAdapters()).toEqual(["fake"]);
  });

  it("throws UnknownConnectorError for unregistered kinds", () => {
    expect(() => getAdapter("nope")).toThrow(UnknownConnectorError);
  });

  it("rejects duplicate registration", () => {
    registerAdapter(new FakeAdapter());
    expect(() => registerAdapter(new FakeAdapter())).toThrow(/already registered/i);
  });
});

describe("FakeAdapter contract", () => {
  it("round-trips tree and content from its fixture", async () => {
    const fake = new FakeAdapter();
    fake.setFixture("root-1", [
      { externalId: "u1", title: "Doc One", revision: "r1", parentExternalId: null, markdown: "# One" },
      { externalId: "u2", title: "Doc Two", revision: "r1", parentExternalId: "u1", markdown: "# Two" }
    ]);
    const creds = { accessToken: "t" };
    const tree = await fake.fetchTree(creds, "root-1");
    expect(tree.map((u) => u.externalId)).toEqual(["u1", "u2"]);
    const doc = await fake.fetchContent(creds, tree[0]);
    expect(doc.markdown).toBe("# One");
  });
});
```

- [ ] **Step 3: Run to verify failure** — `node_modules/.bin/vitest run packages/connectors` → FAIL (modules missing).

- [ ] **Step 4: Implement.** `packages/connectors/src/types.ts` — exactly the interfaces from the block above. `packages/connectors/src/registry.ts`:

```ts
import type { ConnectorAdapter } from "./types.js";

export class UnknownConnectorError extends Error {
  constructor(kind: string) {
    super(`Unknown connector kind: ${kind}`);
  }
}

const adapters = new Map<string, ConnectorAdapter>();

export function registerAdapter(adapter: ConnectorAdapter): void {
  if (adapters.has(adapter.kind)) throw new Error(`Connector "${adapter.kind}" is already registered`);
  adapters.set(adapter.kind, adapter);
}

export function getAdapter(kind: string): ConnectorAdapter {
  const adapter = adapters.get(kind);
  if (!adapter) throw new UnknownConnectorError(kind);
  return adapter;
}

export function listAdapters(): string[] {
  return [...adapters.keys()];
}

export function clearAdapters(): void {
  adapters.clear();
}
```

`packages/connectors/src/fake/fake-adapter.ts` — in-memory adapter with a mutable fixture so sync-engine tests can simulate creates/updates/deletes:

```ts
import type {
  ConnectorAdapter, ConnectorCredentials, NormalizedDocument,
  RootCandidate, SourceChangeEvent, SourceUnit
} from "../types.js";

export interface FakeUnit {
  externalId: string; title: string; revision: string;
  parentExternalId: string | null; markdown: string; url?: string;
}

export class FakeAdapter implements ConnectorAdapter {
  readonly kind = "fake";
  private fixtures = new Map<string, FakeUnit[]>();
  public webhookValid = true;

  setFixture(rootExternalId: string, units: FakeUnit[]): void {
    this.fixtures.set(rootExternalId, units);
  }

  buildAuthUrl(state: string): string {
    return `https://fake.example/authorize?state=${state}`;
  }

  async exchangeCode(code: string) {
    return {
      credentials: { accessToken: `fake-token-${code}` },
      externalWorkspaceId: "fake-workspace",
      externalWorkspaceName: "Fake Workspace"
    };
  }

  async listRoots(): Promise<RootCandidate[]> {
    return [...this.fixtures.keys()].map((id) => ({ externalId: id, title: `Root ${id}`, rootType: "page" }));
  }

  async fetchTree(_creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    return (this.fixtures.get(rootExternalId) ?? []).map(({ markdown: _m, ...unit }) => unit);
  }

  async fetchContent(_creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    for (const units of this.fixtures.values()) {
      const found = units.find((u) => u.externalId === unit.externalId);
      if (found) return { title: found.title, markdown: found.markdown, url: found.url };
    }
    throw new Error(`FakeAdapter: unknown unit ${unit.externalId}`);
  }

  verifyWebhook(): boolean {
    return this.webhookValid;
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as { workspaceId?: string; entityId?: string };
    if (!p?.workspaceId || !p?.entityId) return [];
    return [{ externalWorkspaceId: p.workspaceId, entityExternalId: p.entityId }];
  }
}
```

`packages/connectors/src/index.ts`:

```ts
export * from "./types.js";
export * from "./registry.js";
export { FakeAdapter, type FakeUnit } from "./fake/fake-adapter.js";
```

- [ ] **Step 5: Run to verify pass** — `node_modules/.bin/vitest run packages/connectors` → PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/connectors pnpm-lock.yaml
git commit -m "feat(connectors): adapter interface, registry, fake adapter"
```

---

### Task 3: Sync engine — `syncRoot` in ingest-service

**Files:**
- Create: `services/ingest-service/src/connector-sync.ts`
- Modify: `services/ingest-service/src/index.ts` (export `runSyncRoot`)
- Modify: `services/ingest-service/package.json` (add `"@one-brain/connectors": "workspace:*"`, `"@one-brain/billing": "workspace:*"` if not present)
- Test: `services/ingest-service/src/connector-sync.test.ts` (DB-backed)

**Interfaces:**
- Consumes: `ConnectorAdapter`, `getAdapter` from `@one-brain/connectors`; `createArtifact`, `indexArtifactChunks` from `./artifact.js`; `extractFromText` from `./ingest.js`; `upsertFact` from `./writes.js`; `prisma` from `@one-brain/db`; `decrypt` is NOT used here — credentials arrive already decrypted (platform-api/worker decrypt before calling).
- Produces:

```ts
export interface SyncResult { runId: string; created: number; updated: number; deleted: number; skipped: number }
export async function runSyncRoot(args: {
  adapter: ConnectorAdapter;
  credentials: ConnectorCredentials;
  connection: { id: string; tenantId: string; kind: string };
  root: { id: string; externalId: string; title: string; extractFacts: boolean; folderId: string | null };
  runKind: "initial" | "webhook" | "reconcile" | "manual";
}): Promise<SyncResult>
```

Behavior contract (all verified by the tests below): idempotent by `(externalId, revision)`; new unit → Artifact created (`artifactType: "doc"`, `sourceRef` metadata in `parsedMeta.sourceRef = "source://<kind>/<externalId>"`, `storedBy: "connection:<id>"`, org-scoped `{scopeType:"org", scopeId:"system"}`) + `SyncedDocument` row; changed revision → artifact content replaced + rechunked; unit gone from tree → `SyncedDocument.deletedAt` set, artifact + its `vector_records` deleted; unchanged revision → skipped; `extractFacts: true` → `extractFromText` per created/updated doc with fact confidence `Math.min(fact.confidence, 0.6)`; a `SyncRun` row records counts and status; root's connector folder is created on first sync (`folderKind: "connector"`, name = root title, `sourceUrl` = root URL) and stored back on the SyncRoot.

- [ ] **Step 1: Write the failing DB-backed test** — `services/ingest-service/src/connector-sync.test.ts`:

```ts
import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { FakeAdapter } from "@one-brain/connectors";
import { runSyncRoot } from "./connector-sync.js";

const creds = { accessToken: "t" };

async function makeFixtures() {
  const tenantId = `conn-sync-${randomUUID().slice(0, 8)}`;
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) } });
  const connection = await prisma.connection.create({
    data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" }
  });
  const root = await prisma.syncRoot.create({
    data: { id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id, externalId: "root-1", title: "Root One", rootType: "page" }
  });
  return { tenantId, connection, root };
}

function syncArgs(connection: { id: string; tenantId: string }, root: { id: string; externalId: string; folderId: string | null }, adapter: FakeAdapter, extractFacts = false) {
  return {
    adapter,
    credentials: creds,
    connection: { id: connection.id, tenantId: connection.tenantId, kind: "fake" },
    root: { id: root.id, externalId: root.externalId, title: "Root One", extractFacts, folderId: root.folderId },
    runKind: "manual" as const
  };
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("runSyncRoot", () => {
  it("initial import creates artifacts, synced documents, folder, and a done SyncRun", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc One", revision: "r1", parentExternalId: null, markdown: "# One", url: "https://notion.so/u1" },
      { externalId: "u2", title: "Doc Two", revision: "r1", parentExternalId: null, markdown: "# Two" }
    ]);

    const result = await runSyncRoot(syncArgs(connection, root, adapter));
    expect(result).toMatchObject({ created: 2, updated: 0, deleted: 0, skipped: 0 });

    const docs = await prisma.syncedDocument.findMany({ where: { syncRootId: root.id }, orderBy: { externalId: "asc" } });
    expect(docs).toHaveLength(2);
    const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: docs[0].artifactId } } });
    expect(artifact?.artifactType).toBe("doc");
    expect((artifact?.parsedMeta as Record<string, unknown>).sourceRef).toBe("source://fake/u1");
    expect(artifact?.storedBy).toBe(`connection:${connection.id}`);
    expect(artifact?.vectorized).toBe(true);

    const updatedRoot = await prisma.syncRoot.findUnique({ where: { id: root.id } });
    expect(updatedRoot?.folderId).toBeTruthy();
    expect(updatedRoot?.lastSyncedAt).toBeTruthy();

    const run = await prisma.syncRun.findFirst({ where: { syncRootId: root.id } });
    expect(run?.status).toBe("done");
    expect(run?.createdCount).toBe(2);
  }, 30_000);

  it("re-run with unchanged revisions skips everything (idempotent)", async () => {
    const { connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{ externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "# A" }]);
    await runSyncRoot(syncArgs(connection, root, adapter));
    const freshRoot = await prisma.syncRoot.findUnique({ where: { id: root.id } });
    const second = await runSyncRoot(syncArgs(connection, { ...root, folderId: freshRoot!.folderId }, adapter));
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, skipped: 1 });
  }, 30_000);

  it("revision change updates the artifact; missing unit tombstones it", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "# A" },
      { externalId: "u2", title: "Gone", revision: "r1", parentExternalId: null, markdown: "# B" }
    ]);
    await runSyncRoot(syncArgs(connection, root, adapter));
    const freshRoot = await prisma.syncRoot.findUnique({ where: { id: root.id } });

    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r2", parentExternalId: null, markdown: "# A v2" }
    ]);
    const result = await runSyncRoot(syncArgs(connection, { ...root, folderId: freshRoot!.folderId }, adapter));
    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 1 });

    const gone = await prisma.syncedDocument.findFirst({ where: { syncRootId: root.id, externalId: "u2" } });
    expect(gone?.deletedAt).toBeTruthy();
    const goneArtifact = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: gone!.artifactId } } });
    expect(goneArtifact).toBeNull();
    const goneVectors = await prisma.vectorRecord.findMany({ where: { tenantId, sourceId: { startsWith: gone!.artifactId } } });
    expect(goneVectors).toHaveLength(0);
  }, 30_000);

  it("extractFacts caps confidence at 0.6", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    await prisma.syncRoot.update({ where: { id: root.id }, data: { extractFacts: true } });
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{ externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "Our API base URL is https://api.example.com" }]);
    // extractFromText needs OPENAI_API_KEY — this test provides a stub extractor via the exported seam
    const result = await runSyncRoot({
      ...syncArgs(connection, root, adapter, true),
      extract: async () => ({
        facts: [{ key: "api.base_url", value: "https://api.example.com", confidence: 0.95 }],
        decisions: [], tasks: [], conventions: [], entities: [], edges: []
      })
    } as never);
    expect(result.created).toBe(1);
    const fact = await prisma.fact.findFirst({ where: { tenantId, key: "api.base_url" } });
    expect(fact?.confidence).toBeLessThanOrEqual(0.6);
  }, 30_000);
});
```

- [ ] **Step 2: Run to verify failure** — `DATABASE_URL=... node_modules/.bin/vitest run services/ingest-service/src/connector-sync.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement** — `services/ingest-service/src/connector-sync.ts`:

```ts
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { prisma } from "@one-brain/db";
import type { ConnectorAdapter, ConnectorCredentials } from "@one-brain/connectors";
import { createArtifact, indexArtifactChunks } from "./artifact.js";
import { extractFromText, type ExtractedContent } from "./ingest.js";
import { upsertFact } from "./writes.js";
import { upsertDecision, upsertTask } from "./db.js";

export const CONNECTOR_FACT_CONFIDENCE_CAP = 0.6;
const CONNECTOR_SCOPE = { scopeType: "org" as const, scopeId: "system" };

export interface SyncResult {
  runId: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
}

type Extractor = (text: string, format: string) => Promise<ExtractedContent>;

export async function runSyncRoot(args: {
  adapter: ConnectorAdapter;
  credentials: ConnectorCredentials;
  connection: { id: string; tenantId: string; kind: string };
  root: { id: string; externalId: string; title: string; extractFacts: boolean; folderId: string | null };
  runKind: "initial" | "webhook" | "reconcile" | "manual";
  extract?: Extractor; // test seam; defaults to extractFromText
}): Promise<SyncResult> {
  const { adapter, credentials, connection, root, runKind } = args;
  const extract: Extractor = args.extract ?? extractFromText;
  const tenantId = connection.tenantId;
  const runId = `run_${randomUUID()}`;

  await prisma.syncRun.create({
    data: { id: runId, tenantId, connectionId: connection.id, syncRootId: root.id, kind: runKind }
  });

  const counts = { created: 0, updated: 0, deleted: 0, skipped: 0 };

  try {
    let folderId = root.folderId;
    if (!folderId) {
      folderId = `fold_${randomUUID().slice(0, 12)}`;
      await prisma.knowledgeFolder.create({
        data: {
          id: folderId, tenantId, name: root.title, folderKind: "connector",
          scopeType: "org", scopeId: "system", createdBy: `connection:${connection.id}`,
          importedAt: new Date()
        }
      });
      await prisma.syncRoot.update({ where: { id: root.id }, data: { folderId } });
    }

    const units = await adapter.fetchTree(credentials, root.externalId);
    const seen = new Set(units.map((u) => u.externalId));

    const existing = await prisma.syncedDocument.findMany({ where: { syncRootId: root.id, deletedAt: null } });
    const byExternalId = new Map(existing.map((d) => [d.externalId, d]));

    for (const unit of units) {
      const known = byExternalId.get(unit.externalId);
      if (known && known.externalRevision === unit.revision) {
        counts.skipped += 1;
        continue;
      }

      const doc = await adapter.fetchContent(credentials, unit);
      const sourceRef = `source://${connection.kind}/${unit.externalId}`;

      if (!known) {
        const artifactId = `art_sync_${createHash("sha256").update(`${root.id}:${unit.externalId}`).digest("hex").slice(0, 16)}`;
        await createArtifact({
          id: artifactId, tenantId, name: doc.title, artifactType: "doc",
          mimeType: "text/markdown", content: doc.markdown, visibility: "org",
          scope: CONNECTOR_SCOPE, storedBy: `connection:${connection.id}`
        });
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: artifactId } },
          data: { folderId, parsedMeta: { sourceRef, externalUrl: doc.url ?? null, connectionId: connection.id } }
        });
        await prisma.syncedDocument.create({
          data: {
            id: `sdoc_${randomUUID().slice(0, 12)}`, tenantId, syncRootId: root.id,
            externalId: unit.externalId, externalRevision: unit.revision,
            externalUrl: doc.url ?? null, artifactId
          }
        });
        counts.created += 1;
        if (root.extractFacts) await extractCapped(extract, doc.markdown, tenantId, connection.id, sourceRef);
      } else {
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: known.artifactId } },
          data: { name: doc.title, description: doc.markdown.slice(0, 200) }
        });
        const chunkCount = await indexArtifactChunks({ artifactId: known.artifactId, tenantId, content: doc.markdown });
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: known.artifactId } },
          data: { vectorized: true, chunkCount, sizeBytes: Buffer.byteLength(doc.markdown, "utf-8") }
        });
        await prisma.syncedDocument.update({
          where: { id: known.id },
          data: { externalRevision: unit.revision, externalUrl: doc.url ?? null, syncedAt: new Date() }
        });
        counts.updated += 1;
        if (root.extractFacts) await extractCapped(extract, doc.markdown, tenantId, connection.id, sourceRef);
      }
    }

    for (const stale of existing) {
      if (seen.has(stale.externalId)) continue;
      await prisma.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "artifacts", sourceId: { startsWith: stale.artifactId } } });
      await prisma.artifact.deleteMany({ where: { tenantId, id: stale.artifactId } });
      await prisma.syncedDocument.update({ where: { id: stale.id }, data: { deletedAt: new Date() } });
      counts.deleted += 1;
    }

    await prisma.syncRoot.update({ where: { id: root.id }, data: { lastSyncedAt: new Date() } });
    await prisma.syncRun.update({
      where: { id: runId },
      data: {
        status: "done", finishedAt: new Date(),
        createdCount: counts.created, updatedCount: counts.updated,
        deletedCount: counts.deleted, skippedCount: counts.skipped
      }
    });
  } catch (err) {
    await prisma.syncRun.update({
      where: { id: runId },
      data: { status: "failed", finishedAt: new Date(), errorMessage: String((err as Error).message).slice(0, 500) }
    });
    throw err;
  }

  return { runId, ...counts };
}

async function extractCapped(extract: Extractor, markdown: string, tenantId: string, connectionId: string, sourceRef: string): Promise<void> {
  try {
    const extracted = await extract(markdown, "markdown");
    const storedBy = `connection:${connectionId}`;
    for (const fact of extracted.facts) {
      const id = `src_fact_${createHash("sha256").update(`${tenantId}:${sourceRef}:${fact.key}`).digest("hex").slice(0, 16)}`;
      await upsertFact({
        id, tenantId, key: fact.key, valueJson: { value: fact.value },
        confidence: Math.min(fact.confidence, CONNECTOR_FACT_CONFIDENCE_CAP),
        category: fact.category, sourceRef, storedBy, scope: CONNECTOR_SCOPE
      });
    }
    for (const dec of extracted.decisions) {
      const id = `src_dec_${createHash("sha256").update(`${tenantId}:${sourceRef}:${dec.title}`).digest("hex").slice(0, 16)}`;
      await upsertDecision({ id, tenantId, title: dec.title, rationale: dec.rationale, status: "open", sourceRef, storedBy, scope: CONNECTOR_SCOPE });
    }
    for (const task of extracted.tasks) {
      const id = `src_task_${createHash("sha256").update(`${tenantId}:${sourceRef}:${task.title}`).digest("hex").slice(0, 16)}`;
      await upsertTask({ id, tenantId, title: task.title, status: "open", sourceRef, storedBy, scope: CONNECTOR_SCOPE });
    }
  } catch (err) {
    console.error(`[connector-sync] extraction failed for ${sourceRef}:`, (err as Error).message);
  }
}
```

Note for the implementer: check `ingest.ts` for the exported extraction result type name — if it isn't exported as `ExtractedContent`, export it (one-line change) rather than redefining. If `upsertDecision`/`upsertTask` signatures differ (read `db.ts:167/211`), match them exactly.

Add to `services/ingest-service/src/index.ts`:

```ts
export { runSyncRoot, CONNECTOR_FACT_CONFIDENCE_CAP, type SyncResult } from "./connector-sync.js";
```

Add `"@one-brain/connectors": "workspace:*"` to `services/ingest-service/package.json` dependencies; `pnpm install`.

- [ ] **Step 4: Run to verify pass** — `DATABASE_URL=... node_modules/.bin/vitest run services/ingest-service/src/connector-sync.test.ts` → PASS (4 tests).

- [ ] **Step 5: Run the whole ingest-service suite** — `DATABASE_URL=... node_modules/.bin/vitest run --dir services/ingest-service` → PASS.

- [ ] **Step 6: Commit**

```bash
git add services/ingest-service packages/connectors pnpm-lock.yaml
git commit -m "feat(connectors): idempotent syncRoot engine — artifacts, tombstones, capped extraction, sync runs"
```

---

### Task 4: BullMQ `connector-sync` queue + worker wiring + reconcile sweep

**Files:**
- Create: `services/ingest-service/src/connector-queue.ts`
- Modify: `services/ingest-service/src/worker.ts`
- Modify: `services/ingest-service/src/index.ts` (export queue helpers)
- Test: `services/ingest-service/src/connector-queue.test.ts` (Redis-backed, skip-if-down)

**Interfaces:**
- Consumes: `runSyncRoot` (Task 3), `getAdapter` (Task 2), `decrypt` — NO: the worker cannot import platform-api's crypto. **Decision locked here:** move nothing; duplicate no crypto. Credentials are decrypted by the enqueuer? No — jobs must survive restarts, so the job carries only IDs and the WORKER decrypts. Therefore the encryption helper must be shared: Task 4 Step 3 moves `encrypt`/`decrypt` from `services/platform-api/src/infra/crypto.ts` into a new `packages/connectors/src/crypto.ts` (same implementation, same `CRED_ENCRYPTION_KEY`-style env — read the existing file first and preserve its env var name and algorithm EXACTLY), re-exported from `@one-brain/connectors`; platform-api's `crypto.ts` becomes a re-export shim so existing imports keep working.
- Produces:

```ts
export const CONNECTOR_SYNC_QUEUE_NAME = "connector-sync";
export interface ConnectorSyncJobData { syncRootId: string; runKind: "initial" | "webhook" | "reconcile" | "manual" }
export function createConnectorSyncQueue(connection: Redis): Queue<ConnectorSyncJobData>
export async function enqueueSyncRoot(queue: Queue<ConnectorSyncJobData>, syncRootId: string, runKind: ConnectorSyncJobData["runKind"]): Promise<void>  // jobId = `root:${syncRootId}` → floods dedupe while pending
export function startConnectorSyncWorker(connection: Redis): Worker<ConnectorSyncJobData>   // concurrency 1 per connection via BullMQ group-less simple concurrency 2 overall; job handler loads root+connection, decrypts creds, resolves adapter, calls runSyncRoot
export async function enqueueDueReconciles(queue: Queue<ConnectorSyncJobData>, olderThanMs?: number): Promise<number> // roots with lastSyncedAt older than 24h (default), deletedAt null, connection active
```

- [ ] **Step 1: Write the failing test** — `services/ingest-service/src/connector-queue.test.ts`. Probe Redis at module top level (repo rule: `describe.skipIf` needs the flag before collection):

```ts
import { describe, expect, it, beforeAll } from "vitest";
import { Redis } from "ioredis";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { CONNECTOR_SYNC_QUEUE_NAME, createConnectorSyncQueue, enqueueSyncRoot, enqueueDueReconciles } from "./connector-queue.js";

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
let redisUp = false;
try {
  const probe = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 500, lazyConnect: true });
  await probe.connect();
  await probe.ping();
  await probe.quit();
  redisUp = true;
} catch {
  redisUp = false;
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe.skipIf(!redisUp)("connector sync queue", () => {
  it("dedupes pending jobs for the same root", async () => {
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = createConnectorSyncQueue(connection);
    const rootId = `root-dedupe-${randomUUID().slice(0, 8)}`;
    await enqueueSyncRoot(queue, rootId, "webhook");
    await enqueueSyncRoot(queue, rootId, "webhook");
    await enqueueSyncRoot(queue, rootId, "webhook");
    const waiting = await queue.getWaitingCount();
    const jobs = await queue.getJobs(["waiting", "delayed"]);
    const mine = jobs.filter((j) => j.id === `root:${rootId}`);
    expect(mine).toHaveLength(1);
    expect(waiting).toBeGreaterThanOrEqual(1);
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }, 20_000);

  it("enqueueDueReconciles picks only stale, live roots", async () => {
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = createConnectorSyncQueue(connection);
    const tenantId = `q-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const conn = await prisma.connection.create({
      data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" }
    });
    const staleRoot = await prisma.syncRoot.create({
      data: { id: `root_stale_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "a", title: "A", rootType: "page", lastSyncedAt: new Date(Date.now() - 48 * 3600_000) }
    });
    await prisma.syncRoot.create({
      data: { id: `root_fresh_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "b", title: "B", rootType: "page", lastSyncedAt: new Date() }
    });
    const enqueued = await enqueueDueReconciles(queue);
    expect(enqueued).toBeGreaterThanOrEqual(1);
    const job = await queue.getJob(`root:${staleRoot.id}`);
    expect(job).toBeTruthy();
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }, 20_000);
});
```

- [ ] **Step 2: Run to verify failure** — module missing (or all skipped if Redis down: start Redis first via docker-compose; do not merge on skips).

- [ ] **Step 3: Move crypto to the shared package.** Read `services/platform-api/src/infra/crypto.ts` fully. Create `packages/connectors/src/crypto.ts` with the IDENTICAL implementation and env var name. Replace platform-api's file body with:

```ts
export { encrypt, decrypt } from '@one-brain/connectors';
```

Add `"@one-brain/connectors": "workspace:*"` to platform-api deps. Run `node_modules/.bin/tsc -p services/platform-api/tsconfig.json --noEmit` — must stay green.

- [ ] **Step 4: Implement** — `services/ingest-service/src/connector-queue.ts`:

```ts
import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { prisma } from "@one-brain/db";
import { getAdapter, decrypt, type ConnectorCredentials } from "@one-brain/connectors";
import { runSyncRoot } from "./connector-sync.js";

export const CONNECTOR_SYNC_QUEUE_NAME = "connector-sync";
export const RECONCILE_STALE_MS = 24 * 3600_000;

export interface ConnectorSyncJobData {
  syncRootId: string;
  runKind: "initial" | "webhook" | "reconcile" | "manual";
}

export function createConnectorSyncQueue(connection: Redis): Queue<ConnectorSyncJobData> {
  return new Queue<ConnectorSyncJobData>(CONNECTOR_SYNC_QUEUE_NAME, { connection });
}

export async function enqueueSyncRoot(
  queue: Queue<ConnectorSyncJobData>,
  syncRootId: string,
  runKind: ConnectorSyncJobData["runKind"]
): Promise<void> {
  await queue.add(
    "sync-root",
    { syncRootId, runKind },
    {
      jobId: `root:${syncRootId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: 100,
      removeOnFail: 500
    }
  );
}

export async function enqueueDueReconciles(
  queue: Queue<ConnectorSyncJobData>,
  olderThanMs: number = RECONCILE_STALE_MS
): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const roots = await prisma.syncRoot.findMany({
    where: {
      deletedAt: null,
      connection: { status: "active" },
      OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: cutoff } }]
    },
    select: { id: true }
  });
  for (const root of roots) {
    await enqueueSyncRoot(queue, root.id, "reconcile");
  }
  return roots.length;
}

async function processSyncJob(job: Job<ConnectorSyncJobData>): Promise<void> {
  const root = await prisma.syncRoot.findUnique({
    where: { id: job.data.syncRootId },
    include: { connection: true }
  });
  if (!root || root.deletedAt || root.connection.status !== "active") return;

  const adapter = getAdapter(root.connection.kind);
  const credentials = JSON.parse(decrypt(root.connection.credentialsEncrypted)) as ConnectorCredentials;

  try {
    await runSyncRoot({
      adapter,
      credentials,
      connection: { id: root.connection.id, tenantId: root.tenantId, kind: root.connection.kind },
      root: { id: root.id, externalId: root.externalId, title: root.title, extractFacts: root.extractFacts, folderId: root.folderId },
      runKind: job.data.runKind
    });
  } catch (err) {
    const message = (err as Error).message ?? "";
    // 401/403 from the source → credentials revoked; pause the connection instead of retry-looping.
    if (/\b(401|403|unauthorized|restricted)\b/i.test(message)) {
      await prisma.connection.update({ where: { id: root.connection.id }, data: { status: "auth_error" } });
      return;
    }
    throw err; // BullMQ retries with backoff
  }
}

export function startConnectorSyncWorker(connection: Redis): Worker<ConnectorSyncJobData> {
  const worker = new Worker<ConnectorSyncJobData>(CONNECTOR_SYNC_QUEUE_NAME, processSyncJob, {
    connection,
    concurrency: 2
  });
  worker.on("failed", (job, err) => {
    console.error(`[connector-sync] job ${job?.id} failed:`, err.message);
  });
  return worker;
}
```

Export from `services/ingest-service/src/index.ts`:

```ts
export {
  CONNECTOR_SYNC_QUEUE_NAME, RECONCILE_STALE_MS,
  createConnectorSyncQueue, enqueueSyncRoot, enqueueDueReconciles, startConnectorSyncWorker,
  type ConnectorSyncJobData
} from "./connector-queue.js";
```

Wire into `services/ingest-service/src/worker.ts` (after the upload worker start):

```ts
import { createConnectorSyncQueue, enqueueDueReconciles, startConnectorSyncWorker, registerBuiltinAdapters } from "./connector-queue.js";

registerBuiltinAdapters();
const connectorQueue = createConnectorSyncQueue(connection);
const connectorWorker = startConnectorSyncWorker(connection);

const RECONCILE_INTERVAL_MS = 60 * 60_000; // hourly check; roots stale >24h get enqueued
const reconcileTimer = setInterval(() => {
  enqueueDueReconciles(connectorQueue).catch((err: unknown) => {
    console.error("[connector-reconcile] failed:", (err as Error).message);
  });
}, RECONCILE_INTERVAL_MS);
reconcileTimer.unref();
```

(and add `connectorWorker.close()` + `clearInterval(reconcileTimer)` + `connectorQueue.close()` to `shutdown()`). In THIS task `registerBuiltinAdapters()` in `connector-queue.ts` is an empty function that Task 7 fills:

```ts
export function registerBuiltinAdapters(): void {
  // Notion adapter registered here in Task 7.
}
```

- [ ] **Step 5: Run to verify pass** — `DATABASE_URL=... node_modules/.bin/vitest run services/ingest-service/src/connector-queue.test.ts` with Redis running → PASS (2 tests, not skipped).

- [ ] **Step 6: Commit**

```bash
git add services/ingest-service packages/connectors services/platform-api/src/infra/crypto.ts services/platform-api/package.json pnpm-lock.yaml
git commit -m "feat(connectors): connector-sync queue with root-level dedupe, reconcile sweep, shared crypto"
```

---

### Task 5: Worker becomes a deployed Railway service

**Files:**
- Create: `services/ingest-service/Dockerfile` (model it on `services/mcp-server/Dockerfile` — read that file and adapt: same base image, pnpm setup, prisma generate; CMD runs the worker)
- Create: `services/ingest-service/railway.toml`
- Modify: `services/ingest-service/package.json` (add `"start:worker": "node --import tsx/esm src/worker.ts"`)
- Modify: `services/ingest-service/src/worker.ts` (add health endpoint)

- [ ] **Step 1: Health endpoint** — append to `worker.ts`:

```ts
import { createServer } from "node:http";

const HEALTH_PORT = Number(process.env.PORT ?? "8080");
const healthServer = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, queues: ["document-upload", "connector-sync"] }));
    return;
  }
  res.writeHead(404);
  res.end();
});
healthServer.listen(HEALTH_PORT, "0.0.0.0", () => {
  console.log(`[worker] health on :${HEALTH_PORT}/healthz`);
});
```

(and `healthServer.close()` in `shutdown()`).

- [ ] **Step 2: Dockerfile + railway.toml.** Read `services/mcp-server/Dockerfile` and `services/mcp-server/railway.toml` first; copy their structure exactly, changing: workdir filters to `@one-brain/ingest-service`, start command `pnpm --filter @one-brain/ingest-service start:worker`, healthcheck path `/healthz`. The railway.toml mirrors mcp-server's with `healthcheckPath = "/healthz"`.

- [ ] **Step 3: Verify locally**

Run: `pnpm --filter @one-brain/ingest-service start:worker` (with Redis + Postgres up), then `curl -s localhost:8080/healthz`
Expected: `{"ok":true,...}`; logs show upload worker + connector worker started. Ctrl-C shuts down cleanly.

- [ ] **Step 4: Commit**

```bash
git add services/ingest-service/Dockerfile services/ingest-service/railway.toml services/ingest-service/package.json services/ingest-service/src/worker.ts
git commit -m "feat(worker): deployable ingest worker service — health endpoint, Dockerfile, railway config"
```

**Manual (Paul, at deploy time):** create the Railway service from this Dockerfile, attach `DATABASE_URL`, `REDIS_URL`, `OPENAI_API_KEY`, storage vars, `CRED_ENCRYPTION_KEY` (exact name per crypto.ts), Notion vars.

---

### Task 6: platform-api `connectors` module — connections, roots, runs, OAuth

**Files:**
- Create: `services/platform-api/src/modules/connectors/connectors.module.ts`
- Create: `services/platform-api/src/modules/connectors/connectors.controller.ts`
- Create: `services/platform-api/src/modules/connectors/connectors.service.ts`
- Modify: `services/platform-api/src/app.module.ts` (register `ConnectorsModule`)
- Test: `services/platform-api/src/modules/connectors/connectors.service.test.ts` (DB-backed, FakeAdapter)

**Interfaces:**
- Consumes: `getAdapter`, `registerAdapter`, `FakeAdapter`, `encrypt` from `@one-brain/connectors`; `PLAN_LIMITS`, `resolveEntitlement` from `@one-brain/billing`; `createConnectorSyncQueue`, `enqueueSyncRoot` from `@one-brain/ingest-service`; `RedisService` (`@Optional()`, as in auth.service) for the queue connection; guards `JwtAuthGuard, TenantGuard`.
- Produces REST endpoints (all guarded `JwtAuthGuard, TenantGuard` except the OAuth callback which is `JwtAuthGuard` only — the tenant comes from the state payload):
  - `GET /connectors` → `{ kinds: string[] }`
  - `GET /connectors/:kind/authorize-url?tenantId=` → `{ url }` (service signs a state JWT `{ tenantId, userId, kind }` with existing JWT secret helper, 10 min expiry)
  - `GET /connectors/:kind/callback?code=&state=` → exchanges code, creates Connection (encrypted creds), redirects to `${WEB_APP_URL}/settings/connections?connected=<id>`
  - `GET /connections` → list for tenant (id, kind, status, workspace name, root count, last run)
  - `DELETE /connections/:id` → status `disconnected`, roots soft-deleted (tombstone via one reconcile-style cleanup: set `deletedAt` on roots; artifacts cleaned by a final synthetic sync with empty tree — v1 keeps artifacts and marks roots deleted; document this)
  - `GET /connections/:id/root-candidates` → adapter.listRoots
  - `POST /connections/:id/roots` body `{ externalId, title, rootType, extractFacts? }` → cap check (`PLAN_LIMITS[tier].sourceRoots` via `resolveEntitlement`), create root, enqueue initial sync
  - `DELETE /connections/:id/roots/:rootId` → tombstone root
  - `GET /connections/:id/runs` → last 50 SyncRuns
  - `POST /connections/:id/sync` → enqueue manual sync for all live roots
- Org admin gate: for tenants with `isPersonal: false`, mutating endpoints require membership role `owner`/`admin` (same lookup as `TenantsService`).

- [ ] **Step 1: Write the failing service tests** — `connectors.service.test.ts` (DB-backed pattern; instantiate `ConnectorsService` manually with `{ client: prisma } as never` and a stub queue `{ add: vi.fn() }`; register a `FakeAdapter` in `beforeAll`):

```ts
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { clearAdapters, registerAdapter, FakeAdapter } from "@one-brain/connectors";
import { ConnectorsService } from "./connectors.service.js";

const tenantIds: string[] = [];
const userIds: string[] = [];
const enqueue = vi.fn();
const service = new ConnectorsService({ client: prisma } as never, { enqueueSyncRoot: enqueue } as never);

async function makeUser(): Promise<string> {
  const u = await prisma.user.create({ data: { email: `${randomUUID()}@test.local` } });
  userIds.push(u.id);
  return u.id;
}

async function makeTenant(opts: { isPersonal: boolean }): Promise<string> {
  const id = randomUUID();
  tenantIds.push(id);
  await prisma.tenant.create({ data: { id, name: `t-${id.slice(0, 8)}`, isPersonal: opts.isPersonal, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) } });
  return id;
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  process.env.CRED_ENCRYPTION_KEY = process.env.CRED_ENCRYPTION_KEY ?? "0".repeat(64); // match crypto.ts expectations — verify its env name/format first
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  clearAdapters();
  registerAdapter(new FakeAdapter());
});

afterAll(async () => {
  await prisma.syncRoot.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.connection.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("ConnectorsService", () => {
  it("createConnectionFromCallback stores encrypted credentials and workspace identity", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    expect(conn.kind).toBe("fake");
    const row = await prisma.connection.findUnique({ where: { id: conn.id } });
    expect(row?.externalWorkspaceId).toBe("fake-workspace");
    expect(row?.credentialsEncrypted).not.toContain("fake-token"); // encrypted, not plaintext
  });

  it("addRoot enforces the plan sourceRoots cap and enqueues initial sync", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true }); // trial → cap 10
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    enqueue.mockClear();
    for (let i = 0; i < 10; i++) {
      await service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: `r${i}`, title: `R${i}`, rootType: "page" });
    }
    expect(enqueue).toHaveBeenCalledTimes(10);
    await expect(
      service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: "r10", title: "R10", rootType: "page" })
    ).rejects.toThrow(/source/i);
  });

  it("org tenant: member cannot mutate, admin can", async () => {
    const admin = await makeUser();
    const member = await makeUser();
    const tenantId = await makeTenant({ isPersonal: false });
    await prisma.userTenantMembership.create({ data: { userId: admin, tenantId, role: "admin" } });
    await prisma.userTenantMembership.create({ data: { userId: member, tenantId, role: "member" } });
    await expect(
      service.createConnectionFromCallback({ tenantId, userId: member, kind: "fake", code: "x" })
    ).rejects.toThrow(/admin/i);
    const conn = await service.createConnectionFromCallback({ tenantId, userId: admin, kind: "fake", code: "x" });
    expect(conn.id).toBeTruthy();
  });

  it("removeRoot tombstones and disconnect pauses", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    const root = await service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: "r1", title: "R1", rootType: "page" });
    await service.removeRoot({ tenantId, userId, connectionId: conn.id, rootId: root.id });
    const row = await prisma.syncRoot.findUnique({ where: { id: root.id } });
    expect(row?.deletedAt).toBeTruthy();
    await service.disconnect({ tenantId, userId, connectionId: conn.id });
    const c = await prisma.connection.findUnique({ where: { id: conn.id } });
    expect(c?.status).toBe("disconnected");
  });
});
```

- [ ] **Step 2: Run to verify failure** — module missing.

- [ ] **Step 3: Implement the service** — `connectors.service.ts`. Key methods (complete implementation expected; structure below is the full logic, adapt import paths):

```ts
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { encrypt, getAdapter, listAdapters } from '@one-brain/connectors';
import { PLAN_LIMITS, resolveEntitlement } from '@one-brain/billing';
import { PrismaService } from '../../infra/prisma/prisma.service.js';

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET env var is required');
  return secret;
}

// Injected seam so tests can stub the queue; production wiring provides
// a thin object over the BullMQ queue (see module provider below).
export interface SyncEnqueuer {
  enqueueSyncRoot(syncRootId: string, runKind: 'initial' | 'manual'): Promise<void>;
}

@Injectable()
export class ConnectorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncEnqueuer: SyncEnqueuer,
  ) {}

  listKinds(): { kinds: string[] } {
    return { kinds: listAdapters() };
  }

  buildAuthorizeUrl(args: { tenantId: string; userId: string; kind: string }): { url: string } {
    const adapter = getAdapter(args.kind);
    const state = jwt.sign({ tenantId: args.tenantId, userId: args.userId, kind: args.kind }, getJwtSecret(), { expiresIn: '10m' });
    return { url: adapter.buildAuthUrl(state) };
  }

  verifyState(state: string): { tenantId: string; userId: string; kind: string } {
    return jwt.verify(state, getJwtSecret()) as { tenantId: string; userId: string; kind: string };
  }

  private async assertCanMutate(tenantId: string, userId: string): Promise<void> {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { isPersonal: true } });
    if (!tenant) throw new NotFoundException('Workspace not found');
    if (tenant.isPersonal) return;
    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId, tenantId } },
    });
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      throw new ForbiddenException('Only owners and admins can manage org connections');
    }
  }

  async createConnectionFromCallback(args: { tenantId: string; userId: string; kind: string; code: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    const adapter = getAdapter(args.kind);
    const { credentials, externalWorkspaceId, externalWorkspaceName } = await adapter.exchangeCode(args.code);
    const id = `conn_${randomUUID().slice(0, 12)}`;
    await this.prisma.client.connection.create({
      data: {
        id, tenantId: args.tenantId, kind: args.kind,
        credentialsEncrypted: encrypt(JSON.stringify(credentials)),
        externalWorkspaceId, externalWorkspaceName, createdBy: args.userId,
      },
    });
    return { id, kind: args.kind, externalWorkspaceName };
  }

  async listConnections(tenantId: string) {
    const connections = await this.prisma.client.connection.findMany({
      where: { tenantId, status: { not: 'disconnected' } },
      include: { syncRoots: { where: { deletedAt: null }, select: { id: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return connections.map((c) => ({
      id: c.id, kind: c.kind, status: c.status,
      workspaceName: c.externalWorkspaceName, rootCount: c.syncRoots.length, createdAt: c.createdAt,
    }));
  }

  async listRootCandidates(args: { tenantId: string; connectionId: string }) {
    const connection = await this.requireConnection(args.tenantId, args.connectionId);
    const adapter = getAdapter(connection.kind);
    const { decrypt } = await import('@one-brain/connectors');
    const creds = JSON.parse(decrypt(connection.credentialsEncrypted));
    return { candidates: await adapter.listRoots(creds) };
  }

  async addRoot(args: { tenantId: string; userId: string; connectionId: string; externalId: string; title: string; rootType: string; extractFacts?: boolean }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.requireConnection(args.tenantId, args.connectionId);

    const ent = await resolveEntitlement({ tenantId: args.tenantId, userId: args.userId });
    const cap = ent.tier ? PLAN_LIMITS[ent.tier].sourceRoots : 0;
    const liveRoots = await this.prisma.client.syncRoot.count({
      where: { tenantId: args.tenantId, deletedAt: null },
    });
    if (liveRoots >= cap) {
      throw new BadRequestException(`SOURCE_LIMIT_REACHED: this workspace is at its ${cap} connected-source limit.`);
    }

    const id = `root_${randomUUID().slice(0, 12)}`;
    await this.prisma.client.syncRoot.create({
      data: {
        id, tenantId: args.tenantId, connectionId: args.connectionId,
        externalId: args.externalId, title: args.title, rootType: args.rootType,
        extractFacts: args.extractFacts ?? false,
      },
    });
    await this.syncEnqueuer.enqueueSyncRoot(id, 'initial');
    return { id };
  }

  async removeRoot(args: { tenantId: string; userId: string; connectionId: string; rootId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.prisma.client.syncRoot.updateMany({
      where: { id: args.rootId, tenantId: args.tenantId, connectionId: args.connectionId },
      data: { deletedAt: new Date() },
    });
    return { ok: true };
  }

  async disconnect(args: { tenantId: string; userId: string; connectionId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.prisma.client.connection.updateMany({
      where: { id: args.connectionId, tenantId: args.tenantId },
      data: { status: 'disconnected' },
    });
    await this.prisma.client.syncRoot.updateMany({
      where: { connectionId: args.connectionId, tenantId: args.tenantId },
      data: { deletedAt: new Date() },
    });
    return { ok: true };
  }

  async listRuns(args: { tenantId: string; connectionId: string }) {
    await this.requireConnection(args.tenantId, args.connectionId);
    return this.prisma.client.syncRun.findMany({
      where: { tenantId: args.tenantId, connectionId: args.connectionId },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
  }

  async triggerSync(args: { tenantId: string; userId: string; connectionId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    const roots = await this.prisma.client.syncRoot.findMany({
      where: { tenantId: args.tenantId, connectionId: args.connectionId, deletedAt: null },
      select: { id: true },
    });
    for (const root of roots) await this.syncEnqueuer.enqueueSyncRoot(root.id, 'manual');
    return { enqueued: roots.length };
  }

  private async requireConnection(tenantId: string, connectionId: string) {
    const connection = await this.prisma.client.connection.findFirst({ where: { id: connectionId, tenantId } });
    if (!connection) throw new NotFoundException('Connection not found');
    return connection;
  }
}
```

Note: v1 `disconnect`/`removeRoot` tombstone roots but leave already-synced artifacts in the knowledge tree (documented in the endpoint description); full artifact cleanup ships with the dashboard "delete synced content" affordance later — the spec's tombstone guarantee (nothing orphaned, nothing silently kept fresh) holds because tombstoned roots are excluded from all sync paths.

- [ ] **Step 4: Controller + module.** `connectors.controller.ts` maps the endpoints listed in Interfaces onto the service 1:1 (`@UseGuards(JwtAuthGuard, TenantGuard)` on all except `GET :kind/callback` which uses only `JwtAuthGuard` and reads `tenantId` from the verified state). Callback handler:

```ts
  @Get(':kind/callback')
  @UseGuards(JwtAuthGuard)
  async callback(@Param('kind') kind: string, @Query('code') code: string, @Query('state') state: string, @Res() res: Response) {
    const parsed = this.connectorsService.verifyState(state);
    if (parsed.kind !== kind) throw new BadRequestException('State/kind mismatch');
    const conn = await this.connectorsService.createConnectionFromCallback({ ...parsed, code });
    const webAppUrl = process.env.WEB_APP_URL ?? 'http://localhost:3000';
    res.redirect(`${webAppUrl}/settings/connections?connected=${conn.id}`);
  }
```

`connectors.module.ts` provides the `SyncEnqueuer` from the Redis connection (mirrors how upload.service builds its queue — read `upload.service.ts` for the exact pattern):

```ts
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../../infra/prisma/prisma.module.js';
import { ConnectorsController } from './connectors.controller.js';
import { ConnectorsService, type SyncEnqueuer } from './connectors.service.js';
import { RedisService } from '../../infra/redis/redis.service.js';
import { createConnectorSyncQueue, enqueueSyncRoot } from '@one-brain/ingest-service';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [ConnectorsController],
  providers: [
    {
      provide: 'SYNC_ENQUEUER',
      inject: [RedisService],
      useFactory: (redis: RedisService): SyncEnqueuer => {
        const queue = createConnectorSyncQueue(redis.client);
        return { enqueueSyncRoot: (id, kind) => enqueueSyncRoot(queue, id, kind) };
      },
    },
    { provide: ConnectorsService, inject: [PrismaModule as never, 'SYNC_ENQUEUER'], useFactory: undefined as never },
  ],
})
```

(Implementer: use the idiomatic Nest pattern — `@Inject('SYNC_ENQUEUER')` in the service constructor and a plain `ConnectorsService` provider; the sketch above shows intent, write it the standard way and confirm with typecheck.) Register `ConnectorsModule` in `app.module.ts` imports and register built-in adapters at bootstrap: in `main.ts` add `registerBuiltinAdapters()` from `@one-brain/ingest-service` before `app.listen`.

- [ ] **Step 5: Run tests** — `DATABASE_URL=... JWT_SECRET=dev-secret node_modules/.bin/vitest run services/platform-api/src/modules/connectors` → PASS (4 tests). Then full platform-api suite + typecheck → green.

- [ ] **Step 6: Commit**

```bash
git add services/platform-api pnpm-lock.yaml
git commit -m "feat(connectors): connections module — OAuth flow, roots with plan caps, runs, manual sync"
```

---

### Task 7: Notion adapter

**Files:**
- Create: `packages/connectors/src/notion/notion-adapter.ts`
- Create: `packages/connectors/src/notion/blocks-to-markdown.ts`
- Create: `packages/connectors/src/notion/client.ts`
- Modify: `packages/connectors/src/index.ts` (export `NotionAdapter`)
- Modify: `services/ingest-service/src/connector-queue.ts` (`registerBuiltinAdapters` registers `new NotionAdapter()`)
- Test: `packages/connectors/src/notion/blocks-to-markdown.test.ts`
- Test: `packages/connectors/src/notion/notion-adapter.test.ts` (webhook signature + event parsing + OAuth URL; fixture-based, no network)

**Interfaces:**
- Produces: `class NotionAdapter implements ConnectorAdapter` (`kind: "notion"`). Env: `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI`, `NOTION_WEBHOOK_VERIFICATION_TOKEN`.
- Notion API constants: base `https://api.notion.com/v1`, header `Notion-Version: 2025-09-03`, OAuth authorize `https://api.notion.com/v1/oauth/authorize?client_id=...&response_type=code&owner=user&redirect_uri=...&state=...`, token exchange `POST /v1/oauth/token` with `Authorization: Basic base64(client_id:client_secret)` body `{grant_type:"authorization_code", code, redirect_uri}` → `{ access_token, workspace_id, workspace_name }`.

- [ ] **Step 1: Write failing normalizer tests** — `blocks-to-markdown.test.ts` with a fixture covering: paragraph with bold/italic/code/link rich text, heading_1/2/3, bulleted_list_item + numbered_list_item (consecutive grouping), to_do (checked/unchecked), code block with language, quote, callout, divider, table + table_rows, unsupported block (falls back to plain text or skips silently — assert skip):

```ts
import { describe, expect, it } from "vitest";
import { blocksToMarkdown, richTextToMarkdown } from "./blocks-to-markdown.js";

const rt = (text: string, ann: Partial<{ bold: boolean; italic: boolean; code: boolean }> = {}, href: string | null = null) => ({
  plain_text: text, href,
  annotations: { bold: false, italic: false, code: false, strikethrough: false, ...ann }
});

describe("richTextToMarkdown", () => {
  it("renders annotations and links", () => {
    expect(richTextToMarkdown([rt("plain"), rt("bold", { bold: true }), rt("code", { code: true }), rt("link", {}, "https://x.co")]))
      .toBe("plain**bold**`code`[link](https://x.co)");
  });
});

describe("blocksToMarkdown", () => {
  it("renders headings, lists, todos, code, quote, divider, table", () => {
    const blocks = [
      { type: "heading_1", heading_1: { rich_text: [rt("Title")] } },
      { type: "paragraph", paragraph: { rich_text: [rt("Hello ")], } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [rt("item a")] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [rt("item 1")] } },
      { type: "to_do", to_do: { rich_text: [rt("done thing")], checked: true } },
      { type: "code", code: { rich_text: [rt("const x = 1;")], language: "typescript" } },
      { type: "quote", quote: { rich_text: [rt("wisdom")] } },
      { type: "divider", divider: {} },
      { type: "table", table: {}, __rows: [
        { type: "table_row", table_row: { cells: [[rt("h1")], [rt("h2")]] } },
        { type: "table_row", table_row: { cells: [[rt("a")], [rt("b")]] } }
      ] },
      { type: "unsupported_widget", unsupported_widget: {} }
    ];
    const md = blocksToMarkdown(blocks as never);
    expect(md).toContain("# Title");
    expect(md).toContain("- item a");
    expect(md).toContain("1. item 1");
    expect(md).toContain("- [x] done thing");
    expect(md).toContain("```typescript\nconst x = 1;\n```");
    expect(md).toContain("> wisdom");
    expect(md).toContain("---");
    expect(md).toContain("| h1 | h2 |");
    expect(md).not.toContain("unsupported_widget");
  });
});
```

And failing adapter tests — `notion-adapter.test.ts`:

```ts
import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { NotionAdapter } from "./notion-adapter.js";

const ENV = ["NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI", "NOTION_WEBHOOK_VERIFICATION_TOKEN"] as const;

afterEach(() => { for (const k of ENV) delete process.env[k]; });

function setEnv() {
  process.env.NOTION_CLIENT_ID = "cid";
  process.env.NOTION_CLIENT_SECRET = "csec";
  process.env.NOTION_REDIRECT_URI = "https://api.example.com/connectors/notion/callback";
  process.env.NOTION_WEBHOOK_VERIFICATION_TOKEN = "vtok";
}

describe("NotionAdapter", () => {
  it("buildAuthUrl embeds client id, redirect and state", () => {
    setEnv();
    const url = new URL(new NotionAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("verifyWebhook accepts a valid X-Notion-Signature and rejects a bad one", () => {
    setEnv();
    const adapter = new NotionAdapter();
    const body = JSON.stringify({ type: "page.content_updated", entity: { id: "p1" }, workspace_id: "w1" });
    const sig = "sha256=" + createHmac("sha256", "vtok").update(body).digest("hex");
    expect(adapter.verifyWebhook({ "x-notion-signature": sig }, body)).toBe(true);
    expect(adapter.verifyWebhook({ "x-notion-signature": "sha256=deadbeef" }, body)).toBe(false);
    expect(adapter.verifyWebhook({}, body)).toBe(false);
  });

  it("parseWebhookEvents maps entity + workspace ids", () => {
    setEnv();
    const events = new NotionAdapter().parseWebhookEvents({
      type: "page.content_updated", workspace_id: "w1", entity: { id: "page-9", type: "page" }
    });
    expect(events).toEqual([{ externalWorkspaceId: "w1", entityExternalId: "page-9" }]);
  });
});
```

- [ ] **Step 2: Run to verify failure** — modules missing.

- [ ] **Step 3: Implement.** `client.ts` — throttled fetch wrapper (~3 req/s):

```ts
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const MIN_INTERVAL_MS = 340; // ≈3 req/s

let lastRequestAt = 0;

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

export async function notionFetch<T>(path: string, accessToken: string, init: RequestInit = {}): Promise<T> {
  await throttle();
  const res = await fetch(`${NOTION_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init.headers ?? {})
    }
  });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after") ?? "2");
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return notionFetch(path, accessToken, init);
  }
  if (!res.ok) {
    throw new Error(`Notion API ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export { NOTION_API, NOTION_VERSION };
```

`blocks-to-markdown.ts` — pure functions, no network:

```ts
interface RichText {
  plain_text: string;
  href: string | null;
  annotations: { bold: boolean; italic: boolean; code: boolean; strikethrough: boolean };
}

export function richTextToMarkdown(parts: RichText[]): string {
  return parts.map((p) => {
    let text = p.plain_text;
    if (p.annotations.code) text = `\`${text}\``;
    if (p.annotations.bold) text = `**${text}**`;
    if (p.annotations.italic) text = `*${text}*`;
    if (p.annotations.strikethrough) text = `~~${text}~~`;
    if (p.href) text = `[${text}](${p.href})`;
    return text;
  }).join("");
}

interface NotionBlock {
  type: string;
  [key: string]: unknown;
  __rows?: NotionBlock[]; // table rows attached by the tree walker
}

function rich(block: NotionBlock): string {
  const payload = block[block.type] as { rich_text?: RichText[] } | undefined;
  return richTextToMarkdown(payload?.rich_text ?? []);
}

export function blocksToMarkdown(blocks: NotionBlock[]): string {
  const lines: string[] = [];
  let numberedIndex = 0;

  for (const block of blocks) {
    if (block.type !== "numbered_list_item") numberedIndex = 0;
    switch (block.type) {
      case "heading_1": lines.push(`# ${rich(block)}`); break;
      case "heading_2": lines.push(`## ${rich(block)}`); break;
      case "heading_3": lines.push(`### ${rich(block)}`); break;
      case "paragraph": lines.push(rich(block)); break;
      case "bulleted_list_item": lines.push(`- ${rich(block)}`); break;
      case "numbered_list_item": numberedIndex += 1; lines.push(`${numberedIndex}. ${rich(block)}`); break;
      case "to_do": {
        const checked = (block.to_do as { checked?: boolean })?.checked ? "x" : " ";
        lines.push(`- [${checked}] ${rich(block)}`);
        break;
      }
      case "toggle": lines.push(rich(block)); break; // flattened
      case "code": {
        const lang = (block.code as { language?: string })?.language ?? "";
        lines.push(`\`\`\`${lang}\n${rich(block)}\n\`\`\``);
        break;
      }
      case "quote": lines.push(`> ${rich(block)}`); break;
      case "callout": lines.push(`> ${rich(block)}`); break;
      case "divider": lines.push("---"); break;
      case "bookmark": {
        const url = (block.bookmark as { url?: string })?.url;
        if (url) lines.push(`[${url}](${url})`);
        break;
      }
      case "table": {
        const rows = block.__rows ?? [];
        rows.forEach((row, i) => {
          const cells = ((row.table_row as { cells?: RichText[][] })?.cells ?? []).map((c) => richTextToMarkdown(c));
          lines.push(`| ${cells.join(" | ")} |`);
          if (i === 0) lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
        });
        break;
      }
      default: break; // unsupported types skipped
    }
  }
  return lines.filter((l) => l.length > 0).join("\n\n");
}
```

`notion-adapter.ts`:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  ConnectorAdapter, ConnectorCredentials, NormalizedDocument,
  RootCandidate, SourceChangeEvent, SourceUnit
} from "../types.js";
import { notionFetch } from "./client.js";
import { blocksToMarkdown } from "./blocks-to-markdown.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

interface NotionPage {
  id: string;
  object: string;
  last_edited_time: string;
  url?: string;
  parent?: { type: string; page_id?: string; database_id?: string; data_source_id?: string };
  properties?: Record<string, { type: string; title?: { plain_text: string }[] }>;
}

function pageTitle(page: NotionPage): string {
  for (const prop of Object.values(page.properties ?? {})) {
    if (prop.type === "title") return (prop.title ?? []).map((t) => t.plain_text).join("") || "Untitled";
  }
  return "Untitled";
}

export class NotionAdapter implements ConnectorAdapter {
  readonly kind = "notion";

  buildAuthUrl(state: string): string {
    const url = new URL("https://api.notion.com/v1/oauth/authorize");
    url.searchParams.set("client_id", env("NOTION_CLIENT_ID"));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("owner", "user");
    url.searchParams.set("redirect_uri", env("NOTION_REDIRECT_URI"));
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCode(code: string) {
    const basic = Buffer.from(`${env("NOTION_CLIENT_ID")}:${env("NOTION_CLIENT_SECRET")}`).toString("base64");
    const res = await fetch("https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: env("NOTION_REDIRECT_URI") })
    });
    if (!res.ok) throw new Error(`Notion OAuth exchange failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { access_token: string; workspace_id: string; workspace_name: string | null };
    return {
      credentials: { accessToken: data.access_token } as ConnectorCredentials,
      externalWorkspaceId: data.workspace_id,
      externalWorkspaceName: data.workspace_name ?? "Notion workspace"
    };
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const candidates: RootCandidate[] = [];
    let cursor: string | undefined;
    do {
      const page = await notionFetch<{ results: NotionPage[]; next_cursor: string | null; has_more: boolean }>(
        "/search", creds.accessToken,
        { method: "POST", body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }) }
      );
      for (const item of page.results) {
        // Top-level = shared directly with the integration (workspace-parented or explicitly shared)
        candidates.push({
          externalId: item.id,
          title: item.object === "page" ? pageTitle(item) : ((item as unknown as { title?: { plain_text: string }[] }).title ?? []).map((t) => t.plain_text).join("") || "Untitled",
          rootType: item.object === "page" ? "page" : "database",
          url: item.url
        });
      }
      cursor = page.has_more ? page.next_cursor ?? undefined : undefined;
    } while (cursor);
    return candidates;
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const units: SourceUnit[] = [];
    const queue: Array<{ id: string; parent: string | null }> = [{ id: rootExternalId, parent: null }];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const { id, parent } = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);

      const page = await notionFetch<NotionPage>(`/pages/${id}`, creds.accessToken);
      units.push({
        externalId: page.id,
        title: pageTitle(page),
        revision: page.last_edited_time,
        parentExternalId: parent,
        url: page.url
      });

      // enumerate child pages via block children
      let cursor: string | undefined;
      do {
        const children = await notionFetch<{ results: Array<{ id: string; type: string; has_children: boolean }>; next_cursor: string | null; has_more: boolean }>(
          `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, creds.accessToken
        );
        for (const child of children.results) {
          if (child.type === "child_page") queue.push({ id: child.id, parent: page.id });
        }
        cursor = children.has_more ? children.next_cursor ?? undefined : undefined;
      } while (cursor);
    }
    return units;
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    const blocks: Array<Record<string, unknown> & { type: string; id: string; has_children?: boolean }> = [];
    let cursor: string | undefined;
    do {
      const page = await notionFetch<{ results: typeof blocks; next_cursor: string | null; has_more: boolean }>(
        `/blocks/${unit.externalId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, creds.accessToken
      );
      for (const block of page.results) {
        if (block.type === "child_page") continue; // separate unit
        if (block.type === "table" && block.has_children) {
          const rows = await notionFetch<{ results: Array<Record<string, unknown> & { type: string }> }>(
            `/blocks/${block.id}/children?page_size=100`, creds.accessToken
          );
          (block as { __rows?: unknown }).__rows = rows.results;
        }
        blocks.push(block);
      }
      cursor = page.has_more ? page.next_cursor ?? undefined : undefined;
    } while (cursor);

    return { title: unit.title, markdown: blocksToMarkdown(blocks as never), url: unit.url };
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean {
    const signature = headers["x-notion-signature"];
    if (!signature) return false;
    const expected = "sha256=" + createHmac("sha256", env("NOTION_WEBHOOK_VERIFICATION_TOKEN")).update(rawBody).digest("hex");
    if (expected.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as { workspace_id?: string; entity?: { id?: string } };
    if (!p?.workspace_id || !p?.entity?.id) return [];
    return [{ externalWorkspaceId: p.workspace_id, entityExternalId: p.entity.id }];
  }
}
```

Export from package index; register in `registerBuiltinAdapters()` in `connector-queue.ts`:

```ts
import { registerAdapter, NotionAdapter } from "@one-brain/connectors";

export function registerBuiltinAdapters(): void {
  registerAdapter(new NotionAdapter());
}
```

- [ ] **Step 4: Run to verify pass** — `node_modules/.bin/vitest run packages/connectors` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/connectors services/ingest-service
git commit -m "feat(connectors): notion adapter — oauth, tree walk, blocks-to-markdown, webhook verification"
```

---

### Task 8: Webhook receiver endpoint

**Files:**
- Create: `services/platform-api/src/modules/connectors/webhooks.controller.ts`
- Modify: `services/platform-api/src/modules/connectors/connectors.module.ts` (register controller)
- Modify: `services/platform-api/src/main.ts` (CSRF exemption: the existing exemption list already covers `/billing/webhooks/`; add `req.path?.includes('/connectors/webhooks/')`)
- Test: `services/platform-api/src/modules/connectors/webhooks.controller.test.ts`

**Interfaces:**
- Produces `POST /connectors/webhooks/:kind` — unauthenticated (signature IS the auth). Behavior:
  1. If body contains `verification_token` (Notion's one-time setup POST): log it prominently (`console.log('[connectors] Notion verification_token received: ...')`) and return `{ ok: true }` — Paul pastes it into the Notion dashboard (Task 0).
  2. Verify signature via `getAdapter(kind).verifyWebhook(headers, rawBody)` (rawBody from `req.rawBody` — enabled globally by pricing-v2). Invalid → 401.
  3. `parseWebhookEvents(body)` → for each event, find active connections with matching `kind` + `externalWorkspaceId`; for each, enqueue `webhook` syncs. v1 routing: if a `SyncedDocument` with `externalId = entityExternalId` exists, enqueue only its root; otherwise enqueue ALL live roots of the matching connections (bounded by the source cap; queue dedupe collapses floods).
  4. Always return `{ ok: true }` fast (enqueue only, no sync inline).

- [ ] **Step 1: Write failing tests** — `webhooks.controller.test.ts` (instantiate controller manually with the service + a stub enqueuer; use `FakeAdapter` with `webhookValid` toggled):

```ts
import { beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { clearAdapters, registerAdapter, FakeAdapter } from "@one-brain/connectors";
import { ConnectorWebhooksController } from "./webhooks.controller.js";

const enqueue = vi.fn();
const fake = new FakeAdapter();
const controller = new ConnectorWebhooksController({ client: prisma } as never, { enqueueSyncRoot: enqueue } as never);

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  clearAdapters();
  registerAdapter(fake);
});

function req(body: unknown) {
  return { rawBody: Buffer.from(JSON.stringify(body)), headers: {} } as never;
}

describe("connector webhooks", () => {
  it("acknowledges the one-time verification_token post", async () => {
    const result = await controller.handle("fake", { verification_token: "secret" }, req({ verification_token: "secret" }));
    expect(result).toEqual({ ok: true });
  });

  it("rejects invalid signatures with 401", async () => {
    fake.webhookValid = false;
    await expect(controller.handle("fake", { workspaceId: "w", entityId: "e" }, req({}))).rejects.toThrow(/signature/i);
    fake.webhookValid = true;
  });

  it("routes a known entity to exactly its root; unknown entity fans out to connection roots", async () => {
    const tenantId = `wh-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const conn = await prisma.connection.create({
      data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u", externalWorkspaceId: "ws-1" }
    });
    const rootA = await prisma.syncRoot.create({ data: { id: `ra_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "root-a", title: "A", rootType: "page" } });
    const rootB = await prisma.syncRoot.create({ data: { id: `rb_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "root-b", title: "B", rootType: "page" } });
    await prisma.syncedDocument.create({
      data: { id: `sd_${randomUUID().slice(0, 6)}`, tenantId, syncRootId: rootA.id, externalId: "page-known", externalRevision: "r1", artifactId: "art-x" }
    });

    enqueue.mockClear();
    await controller.handle("fake", { workspaceId: "ws-1", entityId: "page-known" }, req({ workspaceId: "ws-1", entityId: "page-known" }));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(rootA.id, "webhook");

    enqueue.mockClear();
    await controller.handle("fake", { workspaceId: "ws-1", entityId: "page-unknown" }, req({ workspaceId: "ws-1", entityId: "page-unknown" }));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map((c) => c[0]).sort()).toEqual([rootA.id, rootB.id].sort());
  });
});
```

- [ ] **Step 2: Run to verify failure** — controller missing.

- [ ] **Step 3: Implement** — `webhooks.controller.ts`:

```ts
import { Body, Controller, Inject, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { getAdapter } from '@one-brain/connectors';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { SyncEnqueuer } from './connectors.service.js';

@ApiTags('connectors')
@Controller('connectors/webhooks')
export class ConnectorWebhooksController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject('SYNC_ENQUEUER') private readonly syncEnqueuer: SyncEnqueuer,
  ) {}

  @ApiOperation({ summary: 'Source webhook receiver', description: 'Signature-authenticated; enqueues scoped syncs.' })
  @Post(':kind')
  async handle(
    @Param('kind') kind: string,
    @Body() body: Record<string, unknown>,
    @Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> },
  ) {
    // One-time endpoint verification (e.g. Notion posts { verification_token } on subscription creation).
    if (typeof body?.verification_token === 'string') {
      console.log(`[connectors] ${kind} verification_token received: ${body.verification_token}`);
      return { ok: true };
    }

    const adapter = getAdapter(kind);
    const rawBody = req.rawBody?.toString('utf8') ?? JSON.stringify(body);
    if (!adapter.verifyWebhook(req.headers, rawBody)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    for (const event of adapter.parseWebhookEvents(body)) {
      const connections = await this.prisma.client.connection.findMany({
        where: { kind, externalWorkspaceId: event.externalWorkspaceId, status: 'active' },
        select: { id: true, tenantId: true },
      });
      for (const connection of connections) {
        const known = await this.prisma.client.syncedDocument.findFirst({
          where: { tenantId: connection.tenantId, externalId: event.entityExternalId, deletedAt: null },
          select: { syncRootId: true },
        });
        if (known) {
          await this.syncEnqueuer.enqueueSyncRoot(known.syncRootId, 'webhook');
        } else {
          const roots = await this.prisma.client.syncRoot.findMany({
            where: { connectionId: connection.id, deletedAt: null },
            select: { id: true },
          });
          for (const root of roots) await this.syncEnqueuer.enqueueSyncRoot(root.id, 'webhook');
        }
      }
    }
    return { ok: true };
  }
}
```

Widen `SyncEnqueuer`'s runKind union to include `'webhook' | 'reconcile'`. Add the controller to `ConnectorsModule`. In `main.ts`, extend the CSRF exemption condition with `req.path?.includes('/connectors/webhooks/')`.

- [ ] **Step 4: Run to verify pass** — connectors module tests all green; full platform-api suite green.

- [ ] **Step 5: Commit**

```bash
git add services/platform-api
git commit -m "feat(connectors): webhook receiver — signature auth, verification-token capture, scoped enqueue"
```

---

### Task 9: End-to-end contract test + full validation + PR

**Files:**
- Test: `services/ingest-service/src/connector-e2e.test.ts`
- Modify: `.env.example` + `services/platform-api/.env.example` (document `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI`, `NOTION_WEBHOOK_VERIFICATION_TOKEN`, `WEB_APP_URL`)

- [ ] **Step 1: Write the end-to-end contract test** — the platform pipeline with zero network: FakeAdapter → sync → `hybridSearch` finds the content:

```ts
import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { FakeAdapter } from "@one-brain/connectors";
import { hybridSearch } from "@one-brain/memory-core";
import { runSyncRoot } from "./connector-sync.js";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("connector platform e2e", () => {
  it("synced content is retrievable via hybridSearch with source provenance", async () => {
    const tenantId = `e2e-conn-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) } });
    const connection = await prisma.connection.create({
      data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" }
    });
    const root = await prisma.syncRoot.create({
      data: { id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id, externalId: "root-1", title: "Product Docs", rootType: "page" }
    });
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{
      externalId: "prd-1", title: "Pricing PRD", revision: "r1", parentExternalId: null,
      markdown: "# Pricing PRD\n\nZorblatt pricing uses quantum flux discount tiers for enterprise walruses."
    }]);

    await runSyncRoot({
      adapter, credentials: { accessToken: "t" },
      connection: { id: connection.id, tenantId, kind: "fake" },
      root: { id: root.id, externalId: "root-1", title: "Product Docs", extractFacts: false, folderId: null },
      runKind: "initial"
    });

    const results = await hybridSearch({
      tenantId, actorId: "u1", query: "quantum flux discount walruses", scope: { channels: [] }, limit: 10
    });
    const hit = results.hits.find((h) => h.text.includes("quantum flux"));
    expect(hit).toBeTruthy();
    expect(hit?.citation ?? "").toBeTruthy();
  }, 30_000);
});
```

(Implementer: check `hybridSearch`'s exact signature in `services/memory-core/src/retrieval.ts:320` and the hit shape — adjust the call/assertions to the real API, keeping the substance: synced text must come back from tenant-scoped search.)

- [ ] **Step 2: Run it** — PASS.

- [ ] **Step 3: Document env vars** in both `.env.example` files (commented block next to the LemonSqueezy vars):

```
# NOTION_CLIENT_ID=
# NOTION_CLIENT_SECRET=
# NOTION_REDIRECT_URI=
# NOTION_WEBHOOK_VERIFICATION_TOKEN=
# WEB_APP_URL=
```

- [ ] **Step 4: Full validation**

```bash
pnpm lint && pnpm typecheck
DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET=dev-secret pnpm test
```

Expected: all green (Redis-gated tests must run, not skip — Redis up).

- [ ] **Step 5: Push + PR** (no Co-Authored-By):

```bash
git push -u origin feat/source-connectors
gh pr create --base feat/pricing-v2-enforcement --title "Source connectors (N7): platform + Notion adapter" --body "Implements docs/superpowers/specs/2026-07-10-source-connectors-design.md ... retarget to develop after #58 merges."
```

---

## Out of scope (deliberately — matches the spec)

- Web-app Connections UI (`one_brain_web`) — separate plan; the API surface from Task 6 is its contract.
- GitHub adapter (#2) — next after UI; refactors `SkillImportService` fetch code into the adapter.
- Notion database row-level rendering (v1 renders database child pages; database *rows as documents* threshold decision deferred).
- Sync-frequency tiering, artifact hard-cleanup on disconnect, `"document"` search hit type.
