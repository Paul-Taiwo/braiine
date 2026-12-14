import { beforeAll, describe, expect, it, vi } from "vitest";

// Storage is an external boundary — stubbed so the pipeline test needs no R2 creds.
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
import { deleteObject, getObject, putObject } from "@one-brain/storage";
import { prisma } from "@one-brain/db";
import { FakeAdapter } from "@one-brain/connectors";
import { hybridSearch } from "@one-brain/memory-core";
import { dispatchArtifactOutbox, drainVectorOutbox } from "@one-brain/continuity-writes";
import { dispatchToolCall } from "../../mcp-server/src/index.js";
import { readArtifact } from "./artifact.js";
import { appendEventLog } from "./db.js";
import { enqueueConsolidation, processConsolidationQueue } from "./consolidator.js";
import { runSyncRoot } from "./connector-sync.js";
import { processArtifactIndexJob } from "./artifact-index-queue.js";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("connector platform e2e", () => {
  it("keeps a human-edited connector decision linked to its source across another connection's sync", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `connector-human-decision-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    const firstConnection = await prisma.connection.create({ data: {
      id: `conn-first-${suffix}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: actorId
    } });
    const secondConnection = await prisma.connection.create({ data: {
      id: `conn-second-${suffix}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: actorId
    } });
    const firstRoot = await prisma.syncRoot.create({ data: {
      id: `root-first-${suffix}`, tenantId, connectionId: firstConnection.id,
      externalId: "root-first", title: "First", rootType: "page", extractFacts: true
    } });
    const secondRoot = await prisma.syncRoot.create({ data: {
      id: `root-second-${suffix}`, tenantId, connectionId: secondConnection.id,
      externalId: "root-second", title: "Second", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    const unit = { externalId: "doc-2", title: "Decision document", revision: "r1",
      parentExternalId: null, markdown: "# Freeze schema drift" };
    adapter.setFixture("root-first", [unit]);
    adapter.setFixture("root-second", [{ ...unit, revision: "r3" }]);
    const extract = async () => ({ facts: [],
      decisions: [{ title: "Freeze schema drift", rationale: "Connector rationale" }],
      tasks: [], conventions: [], entities: [], edges: [] });
    const sync = (connection: typeof firstConnection, root: typeof firstRoot) => runSyncRoot({
      adapter, credentials: { accessToken: "t" },
      connection: { id: connection.id, tenantId, kind: "fake" },
      root: { id: root.id, externalId: root.externalId, title: root.title,
        extractFacts: true, folderId: null }, runKind: "manual", extract
    });
    expect((await sync(firstConnection, firstRoot)).created).toBe(1);
    const original = await prisma.decision.findFirstOrThrow({ where: { tenantId,
      title: "Freeze schema drift", storedBy: `connection:${firstConnection.id}` } });
    const command = await appendEventLog({ id: `human-command-${suffix}`, tenantId,
      actorId, scope, eventType: "decision.recorded", sourceRef: "tool://brain_capture_event",
      payloadJson: { id: original.id, title: original.title, rationale: "Human rationale",
        status: "open", expectedRevision: original.revision },
      idempotencyKey: `human-command-${suffix}` });
    await enqueueConsolidation({ tenantId, eventId: command.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 })).toBe(1);
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: original.id } } })).toMatchObject({ storedBy: actorId,
        sourceRef: "source://fake/doc-2", rationale: "Human rationale" });
    expect((await sync(secondConnection, secondRoot)).created).toBe(1);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.decision.count({ where: { tenantId,
      title: "Freeze schema drift", status: { not: "archived" } } })).toBe(1);
    expect(await prisma.vectorRecord.findMany({ where: { tenantId,
      sourceTable: "decisions" }, select: { sourceId: true } }))
      .toEqual([{ sourceId: original.id }]);
  }, 30_000);

  it("makes extracted connector state visible to a fresh org-scoped agent", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `connector-continuity-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read"], iat: now, exp: now + 3600, jti: `connector-continuity-${suffix}` };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    const connection = await prisma.connection.create({ data: {
      id: `conn_${suffix}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: actorId
    } });
    const root = await prisma.syncRoot.create({ data: {
      id: `root_${suffix}`, tenantId, connectionId: connection.id,
      externalId: "root-1", title: "Billing docs", rootType: "page", extractFacts: true
    } });
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [{ externalId: "billing", title: "Billing", revision: "r1",
      parentExternalId: null, markdown: "# Billing source" }]);
    let conventionValue = "Require approval";
    const extract = async () => ({
      facts: [{ key: "billing.provider", value: "Acme", confidence: 0.95 }],
      decisions: [{ title: "Use Acme", rationale: "Approved" }],
      tasks: [{ title: "Migrate billing", status: "open" as const }],
      conventions: [{ key: "release.review", value: conventionValue }],
      entities: [], edges: []
    });
    const sync = async (folderId: string | null) => runSyncRoot({
      adapter, credentials: { accessToken: "t" },
      connection: { id: connection.id, tenantId, kind: "fake" },
      root: { id: root.id, externalId: "root-1", title: "Billing docs", extractFacts: true, folderId },
      runKind: "manual", extract
    });
    const resume = async () => (await dispatchToolCall({ tool: "brain_resume_state",
      input: { tenantId, scope } }, undefined, { claims })).output as { stateVersion: string };
    try {
      await sync(null);
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v2`);
      const handoff = (await dispatchToolCall({ tool: "brain_handoff_state",
        input: { tenantId, scope } }, undefined, { claims })).output;
      for (const text of ["billing.provider", "Acme", "Use Acme", "Migrate billing", "Require approval"]) {
        expect(JSON.stringify(handoff)).toContain(text);
      }
      expect((await prisma.knowledgeFolder.findFirstOrThrow({ where: { tenantId } })).scopeId).toBe(tenantId);
      const folderId = (await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).folderId;
      await sync(folderId);
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v2`);
      conventionValue = "Require two approvals";
      adapter.setFixture("root-1", [{ externalId: "billing", title: "Billing", revision: "r2",
        parentExternalId: null, markdown: "# Billing source updated" }]);
      vi.mocked(putObject).mockRejectedValueOnce(new Error("storage temporarily unavailable"));
      expect((await sync(folderId)).skipped).toBe(1);
      expect((await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } })).externalRevision)
        .toBe("r1");
      const oldDocument = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      const initialArtifact = await prisma.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: oldDocument.artifactId } }
      });
      expect((await readArtifact(tenantId, actorId, scope, oldDocument.artifactId)).content)
        .toBe("# Billing source");
      const originalUpload = vi.mocked(putObject).getMockImplementation();
      if (!originalUpload) throw new Error("storage upload stub missing");
      let uncommittedStorageKey = "";
      vi.mocked(putObject).mockImplementationOnce(async (key, body, contentType) => {
        uncommittedStorageKey = key;
        await originalUpload(key, body, contentType);
        await prisma.syncedDocument.update({ where: { id: oldDocument.id },
          data: { externalRevision: "r2-race" } });
      });
      expect((await sync(folderId)).skipped).toBe(1);
      expect((await readArtifact(tenantId, actorId, scope, oldDocument.artifactId)).content)
        .toBe("# Billing source");
      await expect(getObject(uncommittedStorageKey)).resolves.toBeDefined();
      await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
        tenantId, queueName: "storage-cleanup", jobKey: uncommittedStorageKey } },
      data: { availableAt: new Date(0) } });
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(uncommittedStorageKey)).rejects.toThrow("no object");
      await prisma.syncedDocument.update({ where: { id: oldDocument.id },
        data: { externalRevision: "r1" } });
      await sync(folderId);
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v3`);
      const synced = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      expect((await readArtifact(tenantId, actorId, scope, synced.artifactId)).content)
        .toBe("# Billing source updated");
      expect(await prisma.continuityOutbox.findUniqueOrThrow({ where: {
        tenantId_queueName_jobKey: { tenantId, queueName: "storage-cleanup",
          jobKey: initialArtifact.storageKey }
      } })).toMatchObject({ status: "pending" });
      await expect(getObject(initialArtifact.storageKey)).resolves.toBeDefined();
      expect((await sync(folderId)).skipped).toBe(1);
      const originalDelete = vi.mocked(deleteObject).getMockImplementation();
      if (!originalDelete) throw new Error("storage delete stub missing");
      let failedOldRevision = false;
      vi.mocked(deleteObject).mockImplementation(async (key) => {
        if (key === initialArtifact.storageKey && !failedOldRevision) {
          failedOldRevision = true;
          throw new Error("old revision deletion temporarily unavailable");
        }
        await originalDelete(key);
      });
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(initialArtifact.storageKey)).resolves.toBeDefined();
      await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
        tenantId, queueName: "storage-cleanup", jobKey: initialArtifact.storageKey } },
      data: { availableAt: new Date(0) } });
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(initialArtifact.storageKey)).rejects.toThrow("no object");
      vi.mocked(deleteObject).mockImplementation(originalDelete);
      await prisma.fact.create({ data: {
        id: `human-${suffix}`, tenantId, scopeType: "org", scopeId: tenantId,
        key: "billing.override", valueJson: { value: "Human-owned" },
        sourceRef: "source://fake/billing", storedBy: actorId
      } });
      const currentArtifact = await prisma.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: synced.artifactId } }
      });
      adapter.setFixture("root-1", []);
      vi.mocked(deleteObject).mockRejectedValueOnce(new Error("storage deletion temporarily unavailable"));
      expect((await sync(folderId)).deleted).toBe(1);
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v4`);
      expect(await prisma.artifact.findUnique({ where: {
        tenantId_id: { tenantId, id: synced.artifactId } } })).toBeNull();
      await expect(getObject(currentArtifact.storageKey)).resolves.toBeDefined();
      expect((await sync(folderId)).deleted).toBe(0);
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v4`);
      const removed = (await dispatchToolCall({ tool: "brain_handoff_state",
        input: { tenantId, scope } }, undefined, { claims })).output as {
          keyFacts: Array<{ key: string }>;
          openCommitments: Array<{ title: string }>;
          recentDecisions: Array<{ title: string; status: string }>;
          conventions: Array<{ key: string }>;
        };
      expect(removed.keyFacts.some((fact) => fact.key === "billing.provider")).toBe(false);
      expect(removed.keyFacts.some((fact) => fact.key === "billing.override")).toBe(true);
      expect(removed.openCommitments.some((task) => task.title === "Migrate billing")).toBe(false);
      expect(removed.recentDecisions.find((decision) => decision.title === "Use Acme")?.status)
        .toBe("archived");
      expect(removed.conventions.some((convention) => convention.key === "release.review")).toBe(false);

      adapter.setFixture("root-1", [{ externalId: "billing", title: "Billing", revision: "r3",
        parentExternalId: null, markdown: "# Billing source returns" }]);
      expect((await sync(folderId)).created).toBe(1);
      const returnedArtifact = await prisma.artifact.findUniqueOrThrow({ where: {
        tenantId_id: { tenantId, id: synced.artifactId } } });
      expect(returnedArtifact.storageKey).not.toBe(currentArtifact.storageKey);
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(currentArtifact.storageKey)).resolves.toBeDefined();
      await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
        tenantId, queueName: "storage-cleanup", jobKey: currentArtifact.storageKey } },
      data: { availableAt: new Date(0) } });
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(currentArtifact.storageKey)).rejects.toThrow("no object");
      await expect(getObject(returnedArtifact.storageKey)).resolves.toBeDefined();
      expect((await resume()).stateVersion).toBe(`org:${tenantId}:v5`);
      const returned = (await dispatchToolCall({ tool: "brain_handoff_state",
        input: { tenantId, scope } }, undefined, { claims })).output as typeof removed;
      expect(returned.keyFacts.some((fact) => fact.key === "billing.provider")).toBe(true);
      expect(returned.openCommitments.some((task) => task.title === "Migrate billing")).toBe(true);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.taskOperation.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.commitment.deleteMany({ where: { tenantId } });
      await prisma.convention.deleteMany({ where: { tenantId } });
      await prisma.syncedDocument.deleteMany({ where: { tenantId } });
      await prisma.artifact.deleteMany({ where: { tenantId } });
      await prisma.knowledgeFolder.deleteMany({ where: { tenantId } });
      await prisma.syncRun.deleteMany({ where: { tenantId } });
      await prisma.syncRoot.deleteMany({ where: { tenantId } });
      await prisma.connection.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
    }
  }, 30_000);

  it("synced content is retrievable via hybridSearch", async () => {
    const tenantId = `e2e-conn-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({
      data: { id: tenantId, name: tenantId, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) }
    });
    const connection = await prisma.connection.create({
      data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" }
    });
    const root = await prisma.syncRoot.create({
      data: {
        id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id,
        externalId: "root-1", title: "Product Docs", rootType: "page"
      }
    });
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      {
        externalId: "prd-1",
        title: "Pricing PRD",
        revision: "r1",
        parentExternalId: null,
        markdown: "# Pricing PRD\n\nZorblatt pricing uses quantum flux discount tiers for enterprise walruses."
      }
    ]);

    const sync = async (folderId: string | null) => runSyncRoot({
      adapter, credentials: { accessToken: "t" },
      connection: { id: connection.id, tenantId, kind: "fake" },
      root: { id: root.id, externalId: "root-1", title: "Product Docs", extractFacts: false, folderId },
      runKind: "manual"
    });
    const search = async () => hybridSearch({
      tenantId, actorId: "u1", query: "quantum flux discount walruses",
      scope: { channels: [] }, limit: 10
    });
    try {
      await sync(null);
      const folderId = (await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).folderId;
      const document = await prisma.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      await processArtifactIndexJob({ data: { tenantId, artifactId: document.artifactId } });
      const citation = `artifact://${document.artifactId}`;
      expect((await search()).hits.some((hit) => hit.citation === citation
        && hit.text.includes("quantum flux"))).toBe(true);

      adapter.setFixture("root-1", []);
      expect((await sync(folderId)).deleted).toBe(1);
      expect((await search()).hits.some((hit) => hit.citation === citation)).toBe(false);
      expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts" } })).toBe(0);

      adapter.setFixture("root-1", [{ externalId: "prd-1", title: "Pricing PRD", revision: "r2",
        parentExternalId: null,
        markdown: "# Pricing PRD\n\nZorblatt pricing uses quantum flux discount tiers for enterprise walruses again." }]);
      expect((await sync(folderId)).created).toBe(1);
      await processArtifactIndexJob({ data: { tenantId, artifactId: document.artifactId } });
      expect((await search()).hits.some((hit) => hit.citation === citation
        && hit.text.includes("walruses again"))).toBe(true);

    } finally {
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.syncedDocument.deleteMany({ where: { tenantId } });
      await prisma.artifact.deleteMany({ where: { tenantId } });
      await prisma.knowledgeFolder.deleteMany({ where: { tenantId } });
      await prisma.syncRun.deleteMany({ where: { tenantId } });
      await prisma.syncRoot.deleteMany({ where: { tenantId } });
      await prisma.connection.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
  }, 30_000);
});
