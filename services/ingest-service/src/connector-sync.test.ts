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
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { ConnectorAuthError, FakeAdapter } from "@one-brain/connectors";
import { commit, commitConventionLifecycle, commitRecordDelete, commitRecordLifecycle, commitTransfer,
  dispatchArtifactOutbox, prepare, prepareConventionLifecycle, prepareRecordDelete,
  prepareRecordLifecycle, prepareTransfer, writeTaskForPrincipal } from "@one-brain/continuity-writes";
import { deleteObject, getObject } from "@one-brain/storage";
import { runSyncRoot } from "./connector-sync.js";
import { upsertIngestedConvention } from "@one-brain/continuity-writes/test-fixtures";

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

async function runConfiguredSync(args: Parameters<typeof runSyncRoot>[0]) {
  await prisma.syncRoot.update({ where: { id: args.root.id },
    data: { extractFacts: args.root.extractFacts } });
  return runSyncRoot(args);
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("runSyncRoot", () => {
  it("stops the run when a document fetch reports a sign-in failure", async () => {
    const { connection, root } = await makeFixtures();
    class RevokedAdapter extends FakeAdapter {
      override async fetchContent(): Promise<never> {
        throw new ConnectorAuthError("Fake API 401 on /content: token revoked");
      }
    }
    const adapter = new RevokedAdapter();
    adapter.setFixture("root-1", [{ externalId: "doc-1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "# Doc" }]);
    await expect(runConfiguredSync(syncArgs(connection, root, adapter))).rejects.toBeInstanceOf(ConnectorAuthError);
    const run = await prisma.syncRun.findFirstOrThrow({ where: { syncRootId: root.id } });
    expect(run.status).toBe("failed");
  });

  it("uses the current extraction setting when a queued sync carries an older root snapshot", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    await prisma.syncRoot.update({ where: { id: root.id }, data: { extractFacts: false } });
    const adapter = new FakeAdapter();
    adapter.setFixture(root.externalId, [{ externalId: "u1", title: "Doc",
      revision: "r1", parentExternalId: null, markdown: "# One" }]);
    const extract = vi.fn(async () => ({ facts: [{ key: "release.owner", value: "Ada", confidence: 0.6 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: [] }));
    expect((await runSyncRoot({ ...syncArgs(connection, root, adapter, true), extract })).created).toBe(1);
    expect(extract).not.toHaveBeenCalled();
    expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
  });

  it("creates its root folder with one audited version and reuses it after a stale retry", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture(root.externalId, []);
    await runConfiguredSync(syncArgs(connection, root, adapter));
    const first = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    expect(first.folderId).toBeTruthy();
    expect(await prisma.knowledgeFolder.findUniqueOrThrow({ where: { id: first.folderId! } }))
      .toMatchObject({ tenantId, folderKind: "connector", createdBy: `connection:${connection.id}` });
    expect(await prisma.eventLog.count({ where: { tenantId, eventType: "knowledge.folder_created",
      resourceType: "folder", resourceId: first.folderId } })).toBe(1);
    const state = await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event" }
    } });
    expect(state.version).toBe(1n);
    await runConfiguredSync(syncArgs(connection, root, adapter));
    expect((await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).folderId)
      .toBe(first.folderId);
    expect(await prisma.knowledgeFolder.count({ where: { tenantId, folderKind: "connector" } })).toBe(1);
    expect((await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event" }
    } })).version).toBe(1n);
  });

  it("audits connector artifact creation and replacement once per document revision", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    const document = (revision: string, markdown: string) => [{ externalId: "u1",
      title: "Doc", revision, parentExternalId: null, markdown }];
    const version = async () => (await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event" }
    } })).version;
    adapter.setFixture(root.externalId, document("r1", "# One"));
    expect((await runConfiguredSync(syncArgs(connection, root, adapter))).created).toBe(1);
    expect(await version()).toBe(2n);
    const synced = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    expect(await prisma.eventLog.count({ where: { tenantId, eventType: "knowledge.artifact_created",
      resourceType: "artifact", resourceId: synced.artifactId } })).toBe(1);
    adapter.setFixture(root.externalId, document("r2", "# Two"));
    expect((await runConfiguredSync(syncArgs(connection, root, adapter))).updated).toBe(1);
    expect(await version()).toBe(3n);
    expect(await prisma.eventLog.count({ where: { tenantId, eventType: "knowledge.artifact_updated",
      resourceType: "artifact", resourceId: synced.artifactId } })).toBe(1);
    expect((await runConfiguredSync(syncArgs(connection, root, adapter))).skipped).toBe(1);
    expect(await version()).toBe(3n);
  });

  it("anchors a document revision on its artifact while including extracted claims", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture(root.externalId, [{ externalId: "u1", title: "Doc",
      revision: "r1", parentExternalId: null, markdown: "# One" }]);
    const result = await runConfiguredSync({ ...syncArgs(connection, root, adapter, true),
      extract: async () => ({ facts: [{ key: "release.owner", value: "Ada", confidence: 0.6 }],
        decisions: [], tasks: [], conventions: [], entities: [], edges: [] }) });
    expect(result.created).toBe(1);
    const document = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    const revision = await prisma.workingStateRevision.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey_version: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event", version: 2n }
    } });
    const anchor = await prisma.eventLog.findUniqueOrThrow({ where: { id: revision.sourceEventId! } });
    expect(anchor).toMatchObject({ resourceType: "artifact", resourceId: document.artifactId,
      operationKey: revision.operationKey });
    expect(await prisma.eventLog.count({ where: { tenantId,
      operationKey: revision.operationKey, resourceType: "fact" } })).toBe(1);
  });

  it("retires an artifact atomically and lets the source return while old object cleanup retries", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    const document = (revision: string, markdown: string) => [{ externalId: "u1",
      title: "Doc", revision, parentExternalId: null, markdown }];
    const sync = () => runConfiguredSync(syncArgs(connection, root, adapter));
    adapter.setFixture(root.externalId, document("r1", "# One"));
    expect((await sync()).created).toBe(1);
    const first = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    const oldArtifact = await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: first.artifactId } } });
    adapter.setFixture(root.externalId, []);
    vi.mocked(deleteObject).mockRejectedValueOnce(new Error("storage unavailable"));
    expect((await sync()).deleted).toBe(1);
    expect(await prisma.artifact.findUnique({ where: {
      tenantId_id: { tenantId, id: first.artifactId } } })).toBeNull();
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.artifact_deleted", resourceId: first.artifactId } })).toBe(1);
    expect((await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event" }
    } })).version).toBe(3n);
    adapter.setFixture(root.externalId, document("r2", "# Two"));
    expect((await sync()).created).toBe(1);
    const restored = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    const current = await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: restored.artifactId } } });
    expect(current.storageKey).not.toBe(oldArtifact.storageKey);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
    await expect(getObject(current.storageKey)).resolves.toMatchObject({ body: "# Two" });
    await expect(getObject(oldArtifact.storageKey)).resolves.toBeDefined();
    await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
      tenantId, queueName: "storage-cleanup", jobKey: oldArtifact.storageKey } },
    data: { availableAt: new Date(0) } });
    await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
    await expect(getObject(oldArtifact.storageKey)).rejects.toThrow("no object");
    await expect(getObject(current.storageKey)).resolves.toMatchObject({ body: "# Two" });
  });

  it("does not reuse a retirement receipt after a same-revision restore at the same clock time", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    const unit = { externalId: "u1", title: "Doc", revision: "r1",
      parentExternalId: null, markdown: "# One" };
    const sync = () => runConfiguredSync(syncArgs(connection, root, adapter));
    adapter.setFixture(root.externalId, [unit]);
    await sync();
    const original = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    adapter.setFixture(root.externalId, []);
    expect((await sync()).deleted).toBe(1);
    adapter.setFixture(root.externalId, [unit]);
    expect((await sync()).created).toBe(1);
    await prisma.syncedDocument.update({ where: { id: original.id },
      data: { syncedAt: original.syncedAt } });
    adapter.setFixture(root.externalId, []);
    expect((await sync()).deleted).toBe(1);
    expect(await prisma.artifact.findUnique({ where: { tenantId_id: {
      tenantId, id: original.artifactId } } })).toBeNull();
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.artifact_deleted", resourceId: original.artifactId } })).toBe(2);
  });

  it("restores a connector artifact archived by the legacy retirement path", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    const unit = (revision: string, markdown: string) => [{ externalId: "u1",
      title: "Doc", revision, parentExternalId: null, markdown }];
    const sync = () => runConfiguredSync(syncArgs(connection, root, adapter));
    adapter.setFixture(root.externalId, unit("r1", "# One"));
    await sync();
    const document = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
    await prisma.artifact.update({ where: { tenantId_id: { tenantId, id: document.artifactId } },
      data: { visibility: "archived" } });
    await prisma.syncedDocument.update({ where: { id: document.id },
      data: { deletedAt: new Date() } });
    adapter.setFixture(root.externalId, unit("r2", "# Two"));
    expect((await sync()).created).toBe(1);
    expect((await prisma.syncedDocument.findUniqueOrThrow({ where: { id: document.id } })).deletedAt)
      .toBeNull();
    expect(await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: document.artifactId } } })).toMatchObject({
      visibility: "org", name: "Doc" });
  });

  it("rolls back every claim when a later claim in the document conflicts", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{ externalId: "u1", title: "Doc", revision: "r1",
      parentExternalId: null, markdown: "conflicting document" }]);
    const title = "Conflicting decision";
    const decisionId = `src_dec_${createHash("sha256")
      .update(`${tenantId}:${connection.id}:source://fake/u1:${title}`).digest("hex").slice(0, 16)}`;
    await prisma.decision.create({ data: { id: decisionId, tenantId,
      scopeType: "individual", scopeId: "human", title, status: "accepted" } });
    const result = await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract: async () => ({
      facts: [{ key: "should.not.persist", value: "yes", confidence: 0.6 }],
      decisions: [{ title, rationale: "source" }], tasks: [], conventions: [], entities: [], edges: []
    }) });
    expect(result.failed).toBe(1);
    expect(await prisma.fact.count({ where: { tenantId, key: "should.not.persist" } })).toBe(0);
    expect(await prisma.syncedDocument.count({ where: { syncRootId: root.id } })).toBe(0);
    expect(await prisma.artifact.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.artifact_created" } })).toBe(0);
    expect(await prisma.continuityOperation.count({ where: { tenantId,
      action: "artifact.create" } })).toBe(0);
  }, 30_000);

  it("keeps a convention source tied to its original identity", async () => {
    const { tenantId } = await makeFixtures();
    const id = `conv_${randomUUID().slice(0, 12)}`;
    const base = { id, tenantId, scope: { scopeType: "org" as const, scopeId: tenantId },
      key: "review.rule", category: "ingested", actorId: "u1", sourceType: "mcp.ingest_text" };
    await upsertIngestedConvention({ ...base, value: "One", source: "ingest://one" });
    await expect(upsertIngestedConvention({ ...base, value: "Two", source: "ingest://two" }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await prisma.convention.findMany({ where: { tenantId, key: "review.rule" } }))
      .toEqual([expect.objectContaining({ id, value: "One", source: "ingest://one" })]);
  });
  it("does not mark a document synced when required extraction fails", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "# Extract this" }
    ]);
    const failed = await runConfiguredSync({
      ...syncArgs(connection, root, adapter, true),
      extract: async () => { throw new Error("extractor unavailable"); }
    });
    expect(failed).toMatchObject({ skipped: 1, failed: 1 });
    expect(await prisma.syncedDocument.count({ where: { syncRootId: root.id } })).toBe(0);
    expect((await prisma.syncRun.findFirstOrThrow({ where: { syncRootId: root.id } })).status).toBe("partial");
    expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
    const succeed = async () => ({ facts: [], decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    expect((await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract: succeed })).created).toBe(1);
    expect((await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } })).externalRevision)
      .toBe("r1");
    const folderId = (await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).folderId;
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r2", parentExternalId: null, markdown: "# Extract updated" }
    ]);
    const failedUpdate = await runConfiguredSync({
      ...syncArgs(connection, { ...root, folderId }, adapter, true),
      extract: async () => { throw new Error("extractor unavailable again"); }
    });
    expect(failedUpdate).toMatchObject({ skipped: 1, failed: 1 });
    expect((await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } })).externalRevision)
      .toBe("r1");
    expect((await runConfiguredSync({ ...syncArgs(connection, { ...root, folderId }, adapter, true), extract: succeed })).updated)
      .toBe(1);
    expect((await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } })).externalRevision)
      .toBe("r2");
  }, 30_000);

  it("continues after a failed document and retires an unrelated removed document", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    const unit = (externalId: string, revision: string) => ({ externalId, title: externalId,
      revision, parentExternalId: null, markdown: externalId });
    adapter.setFixture("root-1", [unit("removed", "r1")]);
    const empty = async () => ({ facts: [], decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract: empty });
    const fresh = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", [unit("failed", "r1"), unit("later", "r1")]);
    const result = await runConfiguredSync({ ...syncArgs(connection, fresh, adapter, true),
      extract: async (text) => text === "failed" ? Promise.reject(new Error("timeout")) : empty() });
    expect(result).toMatchObject({ created: 1, deleted: 1, skipped: 1, failed: 1 });
    expect(await prisma.syncedDocument.findFirst({ where: { syncRootId: root.id, externalId: "failed" } })).toBeNull();
    expect(await prisma.syncedDocument.findFirst({ where: { syncRootId: root.id, externalId: "later" } })).not.toBeNull();
    expect((await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id, externalId: "removed" } })).deletedAt).not.toBeNull();
    expect((await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).lastSyncedAt).not.toBeNull();
    expect((await prisma.syncRun.findUniqueOrThrow({ where: { id: result.runId } })).status).toBe("partial");
    expect(await prisma.artifact.count({ where: { tenantId, visibility: "org" } })).toBe(1);
  }, 30_000);

  it("creates a new fact identity after its previous identity was superseded", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "one" },
      { externalId: "u2", title: "Other doc", revision: "r1", parentExternalId: null, markdown: "two" }
    ]);
    const extract = async (text: string) => ({ facts: [{ key: "provider", value: text, confidence: 0.6 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    const old = await prisma.fact.findFirstOrThrow({ where: { tenantId, sourceRef: "source://fake/u1" } });
    expect(old.validUntil).not.toBeNull();
    const fresh = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r2", parentExternalId: null, markdown: "three" },
      { externalId: "u2", title: "Other doc", revision: "r1", parentExternalId: null, markdown: "two" }
    ]);
    expect((await runConfiguredSync({ ...syncArgs(connection, fresh, adapter, true), extract })).updated).toBe(1);
    const active = await prisma.fact.findFirstOrThrow({ where: { tenantId, sourceRef: "source://fake/u1", validUntil: null } });
    expect(active.id).not.toBe(old.id);
    expect(active.valueJson).toEqual({ value: "three" });
  }, 30_000);

  it("retires claims omitted from a revised document", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{ externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "one" }]);
    const full = async () => ({ facts: [{ key: "old.fact", value: "one", confidence: 0.6 }],
      decisions: [{ title: "Old decision", rationale: "One" }], tasks: [{ title: "Old task", status: "open" as const }],
      conventions: [{ key: "old.convention", value: "One" }], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract: full });
    const fresh = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", [{ externalId: "u1", title: "Doc", revision: "r2", parentExternalId: null, markdown: "two" }]);
    await runConfiguredSync({ ...syncArgs(connection, fresh, adapter, true), extract: async () => ({
      facts: [], decisions: [], tasks: [], conventions: [], entities: [], edges: [] }) });
    expect((await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "old.fact" } })).validUntil).not.toBeNull();
    expect((await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Old decision" } })).status).toBe("archived");
    expect((await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Old task" } })).status).toBe("archived");
    expect((await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "old.convention" } })).archivedAt).not.toBeNull();
  }, 30_000);

  it("updates the newest connector decision after a person restores an older generation", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    let rationale: string | null = "First";
    const extract = async () => ({ facts: [], decisions: rationale === null ? []
      : [{ title: "Adopt postgres queue", rationale }], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = (revision: string) => {
      adapter.setFixture(root.externalId, [{ externalId: "doc-3", title: "Decisions", revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const older = await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Adopt postgres queue" } });
    rationale = null;
    expect((await sync("r2")).updated).toBe(1);
    rationale = "New generation";
    expect((await sync("r3")).updated).toBe(1);
    const newer = await prisma.decision.findFirstOrThrow({ where: { tenantId,
      title: "Adopt postgres queue", status: { not: "archived" } } });
    expect(newer.id).not.toBe(older.id);
    const retired = await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } });
    await commitRecordLifecycle(await prepareRecordLifecycle({ kind: "decision.restore",
      tenantId, recordId: older.id, expectedRevision: retired.revision,
      operationKey: randomUUID(), principal: { kind: "user", userId } }));
    expect((await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).storedBy).toBe(userId);
    rationale = "Latest";
    expect(await sync("r4")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: newer.id } } })).toMatchObject({ rationale: "Latest",
      storedBy: `connection:${connection.id}` });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).toMatchObject({ rationale: "First", storedBy: userId });
  }, 30_000);

  it("updates the newest connector fact after a person restores an older generation", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    let value: string | null = "First";
    const extract = async () => ({ facts: value === null ? []
      : [{ key: "pricing.tier", value, confidence: 0.6 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = (revision: string) => {
      adapter.setFixture(root.externalId, [{ externalId: "doc-3", title: "Pricing", revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const older = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "pricing.tier" } });
    value = null;
    expect((await sync("r2")).updated).toBe(1);
    value = "New generation";
    expect((await sync("r3")).updated).toBe(1);
    const newer = await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "pricing.tier", validUntil: null } });
    expect(newer.id).not.toBe(older.id);
    const retired = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } });
    await commit(await prepare({ kind: "fact.restore", tenantId, factId: older.id,
      expectedRevision: retired.revision, operationKey: randomUUID(),
      principal: { kind: "user", userId } }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).storedBy).toBe(userId);
    value = "Latest";
    expect(await sync("r4")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: newer.id } } })).toMatchObject({ valueJson: { value: "Latest" },
      storedBy: `connection:${connection.id}` });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).toMatchObject({ valueJson: { value: "First" }, storedBy: userId });
  }, 30_000);

  it("updates the newest connector task after a person restores an older generation", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    let taskTitle: string | null = "Review deployment";
    const extract = async () => ({ facts: [], decisions: [], tasks: taskTitle === null ? []
      : [{ title: taskTitle, status: "open" as const }], conventions: [], entities: [], edges: [] });
    const sync = (revision: string) => {
      adapter.setFixture(root.externalId, [{ externalId: "doc-3", title: "Tasks", revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const older = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Review deployment" } });
    taskTitle = null;
    expect((await sync("r2")).updated).toBe(1);
    taskTitle = "Review deployment";
    expect((await sync("r3")).updated).toBe(1);
    const newer = await prisma.task.findFirstOrThrow({ where: { tenantId,
      title: "Review deployment", status: { not: "archived" } } });
    expect(newer.id).not.toBe(older.id);
    const retired = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } });
    await commitRecordLifecycle(await prepareRecordLifecycle({ kind: "task.restore",
      tenantId, recordId: older.id, expectedRevision: retired.revision,
      operationKey: randomUUID(), principal: { kind: "user", userId } }));
    expect((await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).storedBy).toBe(userId);
    expect(await sync("r4")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: newer.id } } })).toMatchObject({ storedBy: `connection:${connection.id}` });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: older.id } } })).toMatchObject({ storedBy: userId, status: "open" });
  }, 30_000);

  it("detaches a restored connector convention to a human source", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    let value: string | null = "First";
    const extract = async () => ({ facts: [], decisions: [], tasks: [],
      conventions: value === null ? [] : [{ key: "review.required", value }], entities: [], edges: [] });
    const sync = (revision: string) => {
      adapter.setFixture(root.externalId, [{ externalId: "doc-3", title: "Conventions", revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const older = await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "review.required",
      source: { startsWith: "source://" } } });
    value = null;
    expect((await sync("r2")).updated).toBe(1);
    await commitConventionLifecycle(await prepareConventionLifecycle({ kind: "convention.restore",
      tenantId, conventionId: older.id,
      operationKey: randomUUID(), principal: { kind: "user", userId } }));
    const restored = await prisma.convention.findUniqueOrThrow({ where: { id: older.id } });
    expect(restored).toMatchObject({ value: "First", source: `web-ui:detached:${older.id}`,
      archivedAt: null });
    value = "Latest";
    expect(await sync("r3")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: older.id } }))
      .toMatchObject({ value: "First", source: `web-ui:detached:${older.id}`, archivedAt: null });
  }, 30_000);

  it("does not recreate a person-deleted connector convention when its value changes", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    let value = "First";
    const extract = async () => ({ facts: [{ key: "release.owner", value,
      confidence: 0.9 }], decisions: [], tasks: [],
      conventions: [{ key: "review.required", value }], entities: [], edges: [] });
    const sync = (revision: string) => {
      adapter.setFixture(root.externalId, [{ externalId: "doc-1", title: "Policy", revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const original = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "review.required", source: { startsWith: "source://" } } });
    await commitRecordDelete(await prepareRecordDelete({ kind: "convention", tenantId,
      recordId: original.id, operationKey: randomUUID(),
      principal: { kind: "user", userId } }));
    value = "Second";
    expect(await sync("r2")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.convention.findUnique({ where: { id: original.id } })).toBeNull();
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "release.owner", validUntil: null } })).toMatchObject({ valueJson: { value } });
  }, 30_000);

  it("does not recreate a person-deleted connector task after its document returns", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const principal = { kind: "user" as const, userId };
    const adapter = new FakeAdapter();
    let tasks = ["Draft onboarding checklist", "Review access policy"];
    const extract = async () => ({ facts: [], decisions: [],
      tasks: tasks.map((title) => ({ title, status: "open" as const })),
      conventions: [], entities: [], edges: [] });
    const sync = (revision: string, present = true) => {
      adapter.setFixture(root.externalId, present ? [{ externalId: "doc-1", title: "Tasks", revision,
        parentExternalId: null, markdown: `# ${revision}` }] : []);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const target = await prisma.task.findFirstOrThrow({ where: { tenantId,
      title: "Draft onboarding checklist" } });
    tasks = ["Review access policy"];
    expect((await sync("r2")).updated).toBe(1);
    await writeTaskForPrincipal({ id: target.id, tenantId, title: target.title,
      status: "done", scope: { scopeType: "org", scopeId: tenantId },
      expectedRevision: (await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: target.id } } })).revision, operationId: randomUUID() }, principal);
    expect((await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: target.id } } })).storedBy).toBe(userId);
    expect((await sync("r3", false)).deleted).toBe(1);
    const takenOver = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: target.id } } });
    await commitRecordDelete(await prepareRecordDelete({ kind: "task", tenantId,
      recordId: target.id, expectedRevision: takenOver.revision,
      operationKey: randomUUID(), principal }));
    const taskDelete = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
      eventType: "knowledge.task_deleted", resourceId: target.id } });
    expect((taskDelete.payloadJson as Record<string, unknown>).sourceClaimFingerprint).toEqual(expect.any(String));
    tasks = ["Draft onboarding checklist", "Review access policy", "Prepare handoff"];
    expect(await sync("r4")).toMatchObject({ created: 1, failed: 0 });
    expect(await prisma.task.count({ where: { tenantId, title: target.title } })).toBe(0);
    expect(await prisma.task.count({ where: { tenantId, title: "Prepare handoff",
      status: "open" } })).toBe(1);
    await prisma.eventLog.update({ where: { id: taskDelete.id },
      data: { payloadJson: { id: target.id, summary: "task deleted" } } });
    expect(await sync("r5")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.task.count({ where: { tenantId, title: target.title } })).toBe(0);
  }, 30_000);

  it("does not recreate a person-deleted connector fact after its document returns", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const principal = { kind: "user" as const, userId };
    const adapter = new FakeAdapter();
    let facts = [{ key: "support.channel", value: "chat", confidence: 0.6 },
      { key: "billing.provider", value: "stripe", confidence: 0.6 }];
    const extract = async () => ({ facts, decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = (revision: string, present = true) => {
      adapter.setFixture(root.externalId, present ? [{ externalId: "doc-1", title: "Facts", revision,
        parentExternalId: null, markdown: `# ${revision}` }] : []);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const target = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "support.channel" } });
    facts = [{ key: "billing.provider", value: "stripe", confidence: 0.6 }];
    expect((await sync("r2")).updated).toBe(1);
    await commit(await prepare({ kind: "fact.restore", tenantId, factId: target.id,
      expectedRevision: (await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: target.id } } })).revision, operationKey: randomUUID(), principal }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: target.id } } })).storedBy).toBe(userId);
    expect((await sync("r3", false)).deleted).toBe(1);
    await commit(await prepare({ kind: "fact.delete", tenantId, factId: target.id,
      expectedRevision: (await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: target.id } } })).revision, operationKey: randomUUID(), principal }));
    const factDelete = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
      eventType: "knowledge.fact_deleted", resourceId: target.id } });
    expect((factDelete.payloadJson as Record<string, unknown>).sourceClaimFingerprint).toEqual(expect.any(String));
    facts = [{ key: "support.channel", value: "phone", confidence: 0.6 },
      { key: "handoff.owner", value: "Ada", confidence: 0.6 }];
    expect(await sync("r4")).toMatchObject({ created: 1, failed: 0 });
    expect(await prisma.fact.count({ where: { tenantId, key: "support.channel" } })).toBe(0);
    expect(await prisma.fact.count({ where: { tenantId, key: "handoff.owner",
      validUntil: null } })).toBe(1);
    await prisma.eventLog.update({ where: { id: factDelete.id },
      data: { payloadJson: { id: target.id, key: target.key } } });
    expect(await sync("r5")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.fact.count({ where: { tenantId, key: "support.channel" } })).toBe(0);
  }, 30_000);

  it("initial import creates artifacts, synced documents, folder, and a done SyncRun", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc One", revision: "r1", parentExternalId: null, markdown: "# One", url: "https://notion.so/u1" },
      { externalId: "u2", title: "Doc Two", revision: "r1", parentExternalId: null, markdown: "# Two" }
    ]);

    const result = await runConfiguredSync(syncArgs(connection, root, adapter));
    expect(result).toMatchObject({ created: 2, updated: 0, deleted: 0, skipped: 0 });

    const docs = await prisma.syncedDocument.findMany({ where: { syncRootId: root.id }, orderBy: { externalId: "asc" } });
    expect(docs).toHaveLength(2);
    const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: docs[0].artifactId } } });
    expect(artifact?.artifactType).toBe("doc");
    expect((artifact?.parsedMeta as Record<string, unknown>).sourceRef).toBe("source://fake/u1");
    expect(artifact?.storedBy).toBe(`connection:${connection.id}`);
    expect(artifact?.vectorized).toBe(false);
    expect(await prisma.continuityOutbox.count({ where: { tenantId,
      queueName: "artifact-index", status: "pending" } })).toBe(2);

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
    await runConfiguredSync(syncArgs(connection, root, adapter));
    const freshRoot = await prisma.syncRoot.findUnique({ where: { id: root.id } });
    const second = await runConfiguredSync(syncArgs(connection, { ...root, folderId: freshRoot!.folderId }, adapter));
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, skipped: 1 });
  }, 30_000);

  it("revision change updates the artifact; missing unit tombstones it", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r1", parentExternalId: null, markdown: "# A" },
      { externalId: "u2", title: "Gone", revision: "r1", parentExternalId: null, markdown: "# B" }
    ]);
    await runConfiguredSync(syncArgs(connection, root, adapter));
    const freshRoot = await prisma.syncRoot.findUnique({ where: { id: root.id } });

    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Doc", revision: "r2", parentExternalId: null, markdown: "# A v2" }
    ]);
    const result = await runConfiguredSync(syncArgs(connection, { ...root, folderId: freshRoot!.folderId }, adapter));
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
    const result = await runConfiguredSync({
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

  it("does not reopen a completed extracted task when its source is reprocessed", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Launch plan", revision: "r1", parentExternalId: null, markdown: "Finish billing setup" }
    ]);
    const extract = async () => ({
      facts: [], decisions: [], tasks: [{ title: "Finish billing setup", status: "open" as const }],
      conventions: [], entities: [], edges: []
    });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Finish billing setup" } });
    expect(task).toMatchObject({ status: "open", revision: 1 });

    await prisma.task.update({
      where: { tenantId_id: { tenantId, id: task.id } },
      data: { status: "done", revision: { increment: 1 } }
    });
    const freshRoot = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", [
      { externalId: "u1", title: "Launch plan", revision: "r2", parentExternalId: null, markdown: "Finish billing setup, with more details" }
    ]);
    await runConfiguredSync({
      ...syncArgs(connection, { ...root, folderId: freshRoot.folderId }, adapter, true), extract
    });

    expect(await prisma.task.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: task.id } }
    })).toMatchObject({ status: "done", revision: 2 });
  }, 30_000);

  it("keeps extracted state while another root of the same connection still contains the document", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    await prisma.syncRoot.update({ where: { id: root.id }, data: { extractFacts: true } });
    const secondRoot = await prisma.syncRoot.create({ data: {
      id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id,
      externalId: "root-2", title: "Root Two", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    const unit = { externalId: "shared", title: "Shared", revision: "r1",
      parentExternalId: null, markdown: "# Shared" };
    adapter.setFixture("root-1", [unit]);
    adapter.setFixture("root-2", [unit]);
    const extract = async () => ({ facts: [{ key: "shared.provider", value: "Acme", confidence: 0.6 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    await runConfiguredSync({ ...syncArgs(connection, secondRoot, adapter, true), extract });
    const first = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    const second = await prisma.syncRoot.findUniqueOrThrow({ where: { id: secondRoot.id } });
    adapter.setFixture("root-1", []);
    await runConfiguredSync({ ...syncArgs(connection, first, adapter, true), extract });
    expect(await prisma.fact.count({ where: { tenantId, key: "shared.provider",
      OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] } })).toBe(1);
    adapter.setFixture("root-2", []);
    await runConfiguredSync({ ...syncArgs(connection, second, adapter, true), extract });
    expect(await prisma.fact.count({ where: { tenantId, key: "shared.provider",
      OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] } })).toBe(0);
    adapter.setFixture("root-1", [{ ...unit, revision: "r2" }]);
    adapter.setFixture("root-2", [{ ...unit, revision: "r2" }]);
    await runConfiguredSync({ ...syncArgs(connection, first, adapter, true), extract });
    await runConfiguredSync({ ...syncArgs(connection, second, adapter, true), extract });
    adapter.setFixture("root-1", []);
    adapter.setFixture("root-2", []);
    await Promise.all([
      runConfiguredSync({ ...syncArgs(connection, first, adapter, true), extract }),
      runConfiguredSync({ ...syncArgs(connection, second, adapter, true), extract })
    ]);
    expect(await prisma.fact.count({ where: { tenantId, key: "shared.provider",
      OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] } })).toBe(0);
  }, 30_000);

  it("retires a dropped claim only after every root of its connection stops claiming it", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const secondRoot = await prisma.syncRoot.create({ data: {
      id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id,
      externalId: "root-2", title: "Root Two", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    const unit = (markdown: string, revision: string) => ({ externalId: "shared", title: "Shared",
      revision, parentExternalId: null, markdown });
    adapter.setFixture("root-1", [unit("keep", "r1")]);
    adapter.setFixture("root-2", [unit("keep", "r1")]);
    const extract = async (text: string) => ({ facts: text === "keep"
      ? [{ key: "shared.provider", value: "Acme", confidence: 0.6 }] : [],
      decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    await runConfiguredSync({ ...syncArgs(connection, secondRoot, adapter, true), extract });
    const first = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    const second = await prisma.syncRoot.findUniqueOrThrow({ where: { id: secondRoot.id } });
    adapter.setFixture("root-1", [unit("drop", "r2")]);
    await runConfiguredSync({ ...syncArgs(connection, first, adapter, true), extract });
    expect(await prisma.fact.count({ where: { tenantId, key: "shared.provider", validUntil: null } })).toBe(1);
    adapter.setFixture("root-2", []);
    await runConfiguredSync({ ...syncArgs(connection, second, adapter, true), extract });
    expect(await prisma.fact.count({ where: { tenantId, key: "shared.provider", validUntil: null } })).toBe(0);
  }, 30_000);

  it("does not overwrite or retire records a person has taken over from a connector", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    await prisma.syncRoot.update({ where: { id: root.id }, data: { extractFacts: true } });
    const adapter = new FakeAdapter();
    const unit = { externalId: "u1", title: "Source", revision: "r1",
      parentExternalId: null, markdown: "# Source" };
    adapter.setFixture("root-1", [unit]);
    const extract = async () => ({
      facts: [{ key: "billing.provider", value: "Imported", confidence: 0.6 }],
      decisions: [{ title: "Use provider", rationale: "Imported" }],
      tasks: [{ title: "Migrate provider", status: "open" as const }],
      conventions: [{ key: "billing.review", value: "Imported" }],
      entities: [], edges: []
    });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    const fact = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "billing.provider" } });
    const decision = await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Use provider" } });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Migrate provider" } });
    const convention = await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "billing.review" } });
    await prisma.fact.update({ where: { tenantId_id: { tenantId, id: fact.id } },
      data: { valueJson: { value: "Human choice" }, storedBy: "human" } });
    await prisma.decision.update({ where: { tenantId_id: { tenantId, id: decision.id } },
      data: { rationale: "Human choice", storedBy: "human" } });
    await prisma.task.update({ where: { tenantId_id: { tenantId, id: task.id } },
      data: { status: "blocked", storedBy: "human", revision: { increment: 1 } } });
    await prisma.convention.update({ where: { id: convention.id },
      data: { value: "Human choice", source: "web-ui" } });
    const syncedRoot = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", [{ ...unit, revision: "r2" }]);
    await runConfiguredSync({ ...syncArgs(connection, syncedRoot, adapter, true), extract });
    adapter.setFixture("root-1", []);
    await runConfiguredSync({ ...syncArgs(connection, syncedRoot, adapter, true), extract });
    expect(await prisma.fact.findMany({ where: { tenantId, key: "billing.provider" } }))
      .toEqual([expect.objectContaining({ id: fact.id, valueJson: { value: "Human choice" }, validUntil: null })]);
    expect(await prisma.decision.findMany({ where: { tenantId, title: "Use provider" } }))
      .toEqual([expect.objectContaining({ id: decision.id, rationale: "Human choice", status: "open" })]);
    expect(await prisma.task.findMany({ where: { tenantId, title: "Migrate provider" } }))
      .toEqual([expect.objectContaining({ id: task.id, status: "blocked" })]);
    expect(await prisma.convention.findMany({ where: { tenantId, key: "billing.review" } }))
      .toEqual([expect.objectContaining({ id: convention.id, value: "Human choice", archivedAt: null })]);
  }, 30_000);

  it("resyncs a document after a person moves one connector convention", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    const document = (revision: string) => [{ externalId: "doc-1", title: "Handbook",
      revision, parentExternalId: null, markdown: `# Handbook ${revision}` }];
    adapter.setFixture(root.externalId, document("r1"));
    let value = "First";
    const extract = async () => ({
      facts: [{ key: "release.owner", value, confidence: 0.6 }],
      decisions: [], tasks: [],
      conventions: [{ key: "review.required", value }, { key: "deploy.window", value }],
      entities: [], edges: []
    });
    const sync = () => runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    expect((await sync()).created).toBe(1);
    const moved = await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "review.required" } });
    const prepared = await prepareTransfer({ kind: "convention", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: moved.id,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:convention:transfer:${randomUUID()}`,
      principal: { kind: "user", userId } });
    await commitTransfer(prepared);
    const detached = await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } });
    value = "Second";
    adapter.setFixture(root.externalId, document("r2"));
    expect(await sync()).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } }))
      .toMatchObject({ scopeType: "individual", scopeId: userId,
        source: `web-ui:detached:${moved.id}`, value: detached.value,
        updatedAt: detached.updatedAt });
    expect(await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "deploy.window" } }))
      .toMatchObject({ value: "Second", archivedAt: null });
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner",
      validUntil: null } })).toMatchObject({ valueJson: { value: "Second" } });
    expect(await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id,
      externalId: "doc-1" } })).toMatchObject({ externalRevision: "r2" });
  }, 30_000);

  it("resyncs a document after a person moves one connector fact", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    const document = (revision: string) => [{ externalId: "doc-1", title: "Handbook",
      revision, parentExternalId: null, markdown: `# Handbook ${revision}` }];
    adapter.setFixture(root.externalId, document("r1"));
    let value = "First";
    const extract = async () => ({ facts: [
      { key: "release.owner", value, confidence: 0.6 },
      { key: "support.channel", value, confidence: 0.6 }
    ], decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = () => runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    expect((await sync()).created).toBe(1);
    const moved = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner" } });
    const prepared = await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: moved.id, expectedRevision: moved.revision,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:fact:transfer:${randomUUID()}`,
      principal: { kind: "user", userId } });
    await commitTransfer(prepared);
    const detached = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: moved.id } } });
    value = "Second";
    adapter.setFixture(root.externalId, document("r2"));
    expect(await sync()).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: moved.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        storedBy: userId, valueJson: detached.valueJson, revision: detached.revision });
    expect(await prisma.fact.count({ where: { tenantId, key: "release.owner",
      scopeType: "org" } })).toBe(0);
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "support.channel", scopeType: "org", validUntil: null } }))
      .toMatchObject({ valueJson: { value: "Second" } });
    expect(await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id,
      externalId: "doc-1" } })).toMatchObject({ externalRevision: "r2" });
  }, 30_000);

  it("does not recreate a connector fact moved to another tenant", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const personalTenantId = `personal_${randomUUID().slice(0, 8)}`;
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.tenant.create({ data: { id: personalTenantId, name: personalTenantId } });
    await prisma.userTenantMembership.createMany({ data: [
      { userId, tenantId, role: "owner" },
      { userId, tenantId: personalTenantId, role: "owner" }
    ] });
    const adapter = new FakeAdapter();
    const document = (revision: string) => [{ externalId: "doc-1", title: "Handbook",
      revision, parentExternalId: null, markdown: `# Handbook ${revision}` }];
    adapter.setFixture(root.externalId, document("r1"));
    let value = "First";
    const extract = async () => ({ facts: [
      { key: "release.owner", value, confidence: 0.6 },
      { key: "support.channel", value, confidence: 0.6 }
    ], decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = () => runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    expect((await sync()).created).toBe(1);
    const moved = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner" } });
    const prepared = await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: personalTenantId, recordId: moved.id, expectedRevision: moved.revision,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:fact:transfer:${randomUUID()}`,
      principal: { kind: "user", userId } });
    await commitTransfer(prepared);
    const detached = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: personalTenantId, id: moved.id } } });
    value = "Second";
    adapter.setFixture(root.externalId, document("r2"));
    expect(await sync()).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.fact.count({ where: { tenantId, key: "release.owner" } })).toBe(0);
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: personalTenantId, id: moved.id } } })).toMatchObject({
        valueJson: detached.valueJson, revision: detached.revision });
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "support.channel", scopeType: "org", validUntil: null } }))
      .toMatchObject({ valueJson: { value: "Second" } });
  }, 30_000);

  it("keeps syncing a returned document's fact after another connection supersedes it", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const other = await prisma.connection.create({ data: { id: `conn_${randomUUID().slice(0, 8)}`,
      tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" } });
    const otherRoot = await prisma.syncRoot.create({ data: { id: `root_${randomUUID().slice(0, 8)}`,
      tenantId, connectionId: other.id, externalId: "root-2", title: "Root Two", rootType: "page" } });
    const adapter = new FakeAdapter();
    let value = "First";
    const extract = async (markdown: string) => ({ facts: [{ key: "release.owner",
      value: markdown.startsWith("# Other") ? "Other" : value, confidence: 0.6 }],
    decisions: [], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = (revision: string | null) => {
      adapter.setFixture(root.externalId, revision ? [{ externalId: "doc-1", title: "Handbook",
        revision, parentExternalId: null, markdown: `# Handbook ${revision}` }] : []);
      return runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    };
    expect((await sync("r1")).created).toBe(1);
    const moved = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner" } });
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: moved.id, expectedRevision: moved.revision,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:fact:transfer:${randomUUID()}`, principal: { kind: "user", userId } }));
    expect((await sync(null)).deleted).toBe(1);
    value = "Second";
    expect(await sync("r2")).toMatchObject({ created: 1, failed: 0 });
    adapter.setFixture(otherRoot.externalId, [{ externalId: "doc-9", title: "Other",
      revision: "o1", parentExternalId: null, markdown: "# Other" }]);
    expect(await runConfiguredSync({ ...syncArgs(other, otherRoot, adapter, true), extract }))
      .toMatchObject({ created: 1, failed: 0 });
    value = "Third";
    expect(await sync("r3")).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.fact.findMany({ where: { tenantId, key: "release.owner", scopeType: "org",
      validUntil: null }, select: { valueJson: true } })).toEqual([{ valueJson: { value: "Third" } }]);
  }, 30_000);

  it("resyncs when connector decision and task ids have moved out of scope", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const userId = `owner_${randomUUID().slice(0, 8)}`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const adapter = new FakeAdapter();
    const document = (revision: string) => [{ externalId: "doc-1", title: "Handbook",
      revision, parentExternalId: null, markdown: `# Handbook ${revision}` }];
    adapter.setFixture(root.externalId, document("r1"));
    let value = "First";
    const extract = async () => ({ facts: [],
      decisions: [{ title: "Use database", rationale: value }],
      tasks: [{ title: "Migrate database", status: "open" as const }],
      conventions: [{ key: "deploy.window", value }], entities: [], edges: [] });
    const sync = () => runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    expect((await sync()).created).toBe(1);
    const decision = await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Use database" } });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Migrate database" } });
    await prisma.decision.update({ where: { tenantId_id: { tenantId, id: decision.id } },
      data: { scopeType: "individual", scopeId: userId, storedBy: userId } });
    await prisma.task.update({ where: { tenantId_id: { tenantId, id: task.id } },
      data: { scopeType: "individual", scopeId: userId, storedBy: userId } });
    const detachedDecision = await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } });
    const detachedTask = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } });
    value = "Second";
    adapter.setFixture(root.externalId, document("r2"));
    expect(await sync()).toMatchObject({ updated: 1, failed: 0 });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        storedBy: userId, rationale: detachedDecision.rationale,
        revision: detachedDecision.revision });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        storedBy: userId, status: detachedTask.status, revision: detachedTask.revision });
    expect(await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "deploy.window" } }))
      .toMatchObject({ value: "Second", archivedAt: null });
  }, 30_000);

  it("does not let one connection retire another connection's same-named task", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const otherConnection = await prisma.connection.create({ data: {
      id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake",
      credentialsEncrypted: "x", createdBy: "u1"
    } });
    const otherRoot = await prisma.syncRoot.create({ data: {
      id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: otherConnection.id,
      externalId: "root-2", title: "Root Two", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    const unit = { externalId: "same-document", title: "Source", revision: "r1",
      parentExternalId: null, markdown: "# Source" };
    adapter.setFixture("root-1", [unit]);
    adapter.setFixture("root-2", [unit]);
    const extract = async () => ({ facts: [], decisions: [],
      tasks: [{ title: "Ship source", status: "open" as const }],
      conventions: [], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    await runConfiguredSync({ ...syncArgs(otherConnection, otherRoot, adapter, true), extract });
    const firstRoot = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", []);
    await runConfiguredSync({ ...syncArgs(connection, firstRoot, adapter, true), extract });
    const tasks = await prisma.task.findMany({ where: { tenantId, title: "Ship source" } });
    expect(tasks).toHaveLength(2);
    expect(tasks.find((task) => task.storedBy === `connection:${connection.id}`)?.status).toBe("archived");
    expect(tasks.find((task) => task.storedBy === `connection:${otherConnection.id}`)?.status).toBe("open");
  }, 30_000);

  it("keeps identical convention keys independently owned by two connections", async () => {
    const { tenantId, connection, root } = await makeFixtures();
    const otherConnection = await prisma.connection.create({ data: {
      id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1"
    } });
    const otherRoot = await prisma.syncRoot.create({ data: {
      id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: otherConnection.id,
      externalId: "root-2", title: "Other", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    const unit = { externalId: "shared", title: "Doc", revision: "r1", parentExternalId: null, markdown: "same" };
    adapter.setFixture("root-1", [unit]);
    adapter.setFixture("root-2", [unit]);
    const extract = async () => ({ facts: [], decisions: [], tasks: [],
      conventions: [{ key: "review.rule", value: "Review" }], entities: [], edges: [] });
    await runConfiguredSync({ ...syncArgs(connection, root, adapter, true), extract });
    await runConfiguredSync({ ...syncArgs(otherConnection, otherRoot, adapter, true), extract });
    const initial = await prisma.convention.findMany({ where: { tenantId, key: "review.rule", archivedAt: null } });
    expect(initial).toHaveLength(2);
    expect(new Set(initial.map((row) => row.id)).size).toBe(2);
    const first = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    adapter.setFixture("root-1", []);
    await runConfiguredSync({ ...syncArgs(connection, first, adapter, true), extract });
    expect(await prisma.convention.count({ where: { tenantId, key: "review.rule", archivedAt: null } })).toBe(1);
  }, 30_000);
});
