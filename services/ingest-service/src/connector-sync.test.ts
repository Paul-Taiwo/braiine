import { beforeAll, describe, expect, it, vi } from "vitest";

// Storage is an external boundary — stubbed so the engine tests need no R2 creds.
vi.mock("@one-brain/storage", () => {
  const store = new Map<string, { body: string; contentType: string }>();
  return {
    putObject: vi.fn(async (key: string, body: Buffer | string, contentType: string) => {
      store.set(key, { body: body.toString(), contentType });
    }),
    getObject: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return item;
    }),
    getObjectBuffer: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return { body: Buffer.from(item.body), contentType: item.contentType };
    }),
    deleteObject: vi.fn(async (key: string) => {
      store.delete(key);
    })
  };
});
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

function syncArgs(
  connection: { id: string; tenantId: string },
  root: { id: string; externalId: string; folderId: string | null },
  adapter: FakeAdapter,
  extractFacts = false
) {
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
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "Our API base URL is https://api.example.com" }
    ]);
    const result = await runSyncRoot({
      ...syncArgs(connection, root, adapter, true),
      extract: async () => ({
        facts: [{ key: "api.base_url", value: "https://api.example.com", confidence: 0.95 }],
        decisions: [],
        tasks: [],
        conventions: [],
        entities: [],
        edges: []
      })
    });
    expect(result.created).toBe(1);
    const fact = await prisma.fact.findFirst({ where: { tenantId, key: "api.base_url" } });
    expect(Number(fact?.confidence)).toBeLessThanOrEqual(0.6);
  }, 30_000);
});
