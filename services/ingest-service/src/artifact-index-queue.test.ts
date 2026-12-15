import { beforeAll, describe, expect, it, vi } from "vitest";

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
import { deleteObject, getObjectBuffer, putObject } from "@one-brain/storage";
import { commitArtifactIndex, commitArtifactLifecycle, prepareArtifactLifecycle,
  dispatchArtifactOutbox, queueArtifactStorageCleanup, withContinuityClock } from "@one-brain/continuity-writes";
import { createArtifact, prepareArtifactChunks, queueLegacyArtifactStorageCleanup } from "./artifact.js";
import { processArtifactIndexJob } from "./artifact-index-queue.js";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("artifact index queue", () => {
  it("default artifact creation queues indexing without embedding", async () => {
    const tenantId = `aidx-async-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const priorProvider = process.env.EMBEDDING_PROVIDER;
    const priorKey = process.env.OPENAI_API_KEY;
    process.env.EMBEDDING_PROVIDER = "openai";
    delete process.env.OPENAI_API_KEY;
    try {
      await createArtifact({ id: artifactId, tenantId, name: "async.md", artifactType: "doc",
        mimeType: "text/markdown", content: "Async artifact vector", visibility: "private",
        scope: { scopeType: "individual", scopeId: userId }, storedBy: userId });
    } finally {
      if (priorProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = priorProvider;
      if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = priorKey;
    }
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts" } })).toBe(0);
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "artifact-index",
      status: "pending" } })).toBe(1);
    await processArtifactIndexJob({ data: { tenantId, artifactId } });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts" } })).toBe(1);
  });
  it("rearms a sent cleanup row when the same storage key is abandoned again", async () => {
    const tenantId = `cleanup-rearm-${randomUUID().slice(0, 8)}`;
    const storageKey = `${tenantId}/artifacts/reused`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
      queueName: "storage-cleanup", jobKey: storageKey, payloadJson: { storageKey },
      status: "sent", sentAt: new Date(), availableAt: new Date(0) } });
    await queueArtifactStorageCleanup(tenantId, storageKey);
    expect(await prisma.continuityOutbox.findUniqueOrThrow({ where: {
      tenantId_queueName_jobKey: { tenantId, queueName: "storage-cleanup", jobKey: storageKey }
    } })).toMatchObject({ status: "pending", sentAt: null, attempts: 0 });
  });

  it("claims a cleanup row so concurrent dispatchers delete once", async () => {
    const tenantId = `cleanup-race-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const storageKey = `${tenantId}/artifacts/abandoned`;
    await prisma.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
      queueName: "storage-cleanup", jobKey: storageKey, payloadJson: { storageKey },
      status: "pending", availableAt: new Date(0) } });
    let calls = 0;
    const remove = async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 40)); };
    await Promise.all([1, 2].map(() => dispatchArtifactOutbox({ tenantId,
      enqueueIndex: async () => {}, deleteObject: remove })));
    expect(calls).toBe(1);
  });

  it("marks a cleanup row dead after five failed attempts", async () => {
    const tenantId = `cleanup-cap-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const storageKey = `${tenantId}/artifacts/unavailable`;
    await prisma.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
      queueName: "storage-cleanup", jobKey: storageKey, payloadJson: { storageKey },
      status: "pending", availableAt: new Date(0) } });
    let calls = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const now = new Date(Date.UTC(2024, 0, 1, 0, attempt + 1));
      await withContinuityClock(() => now, () => dispatchArtifactOutbox({ tenantId,
        enqueueIndex: async () => {}, deleteObject: async () => {
          calls += 1;
          throw new Error("storage unavailable");
        } }));
    }
    expect(calls).toBe(5);
    expect(await prisma.continuityOutbox.findFirstOrThrow({ where: { tenantId } }))
      .toMatchObject({ status: "dead", attempts: 5 });
  });
  it("uses the continuity clock for artifact creation and index availability", async () => {
    const tenantId = `aidx-clock-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    const fixed = new Date("2024-04-05T06:07:08.000Z");
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await withContinuityClock(() => fixed, () => createArtifact({ id: artifactId, tenantId,
      name: "clock.md", artifactType: "doc", mimeType: "text/markdown",
      content: "Clocked text", visibility: "private",
      scope: { scopeType: "individual", scopeId: userId }, storedBy: userId }));
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: artifactId } } });
    expect(artifact.createdAt).toEqual(fixed);
    expect(artifact.updatedAt).toEqual(fixed);
    const outbox = await prisma.continuityOutbox.findFirstOrThrow({ where: { tenantId,
      queueName: "artifact-index" } });
    expect(outbox.availableAt.getTime()).toBeLessThanOrEqual(fixed.getTime());
  });
  it("removes archived vectors and reindexes only after restoration", async () => {
    const tenantId = `aidx-life-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await createArtifact({ id: artifactId, tenantId, name: "lifecycle.md", artifactType: "doc",
      mimeType: "text/markdown", content: "Keep this searchable", visibility: "private",
      scope: { scopeType: "individual", scopeId: userId }, storedBy: userId });
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: artifactId } } });
    const principal = { kind: "user" as const, userId };
    await commitArtifactLifecycle(await prepareArtifactLifecycle({ kind: "artifact.archive",
      tenantId, artifactId, operationKey: randomUUID(), principal }));
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts",
      sourceId: { startsWith: `${artifactId}:chunk:` } } })).toBe(0);
    await processArtifactIndexJob({ data: { tenantId, artifactId, storageKey: artifact.storageKey } });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts",
      sourceId: { startsWith: `${artifactId}:chunk:` } } })).toBe(0);
    await commitArtifactLifecycle(await prepareArtifactLifecycle({ kind: "artifact.restore",
      tenantId, artifactId, operationKey: randomUUID(), principal }));
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "artifact-index",
      payloadJson: { path: ["artifactId"], equals: artifactId }, status: "pending" } })).toBeGreaterThan(0);
    await processArtifactIndexJob({ data: { tenantId, artifactId, storageKey: artifact.storageKey } });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts",
      sourceId: { startsWith: `${artifactId}:chunk:` } } })).toBeGreaterThan(0);
  });

  it("indexes with scope metadata from the current artifact", async () => {
    const tenantId = `aidx-scope-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await createArtifact({ id: artifactId, tenantId, name: "scope.md", artifactType: "doc",
      mimeType: "text/markdown", content: "Current scope", visibility: "org",
      scope: { scopeType: "org", scopeId: tenantId }, storedBy: userId, index: false });
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: artifactId } } });
    const chunks = await prepareArtifactChunks({ artifactId, tenantId, content: "Current scope" });
    await commitArtifactIndex({ tenantId, artifactId, storageKey: artifact.storageKey,
      chunks: chunks.map((chunk) => ({ ...chunk,
        metadataJson: JSON.stringify({ scopeType: "individual", scopeId: "stale" }) })) });
    expect((await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId,
      sourceTable: "artifacts", sourceId: `${artifactId}:chunk:0` } })).metadataJson)
      .toMatchObject({ scopeType: "org", scopeId: tenantId, projectId: null });
  });
  it("createArtifact with index:false defers; the job embeds and flips vectorized", async () => {
    const tenantId = `aidx-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const artifactId = `art_${randomUUID().slice(0, 12)}`;

    await createArtifact({
      id: artifactId,
      tenantId,
      name: "deferred.md",
      artifactType: "doc",
      mimeType: "text/markdown",
      content: "# Deferred\n\nIndexing happens in the worker now.",
      visibility: "private",
      scope: { scopeType: "individual", scopeId: userId },
      storedBy: userId,
      index: false
    });

    const before = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
    expect(before?.vectorized).toBe(false);
    expect(before?.chunkCount).toBe(0);
    const state = await prisma.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "individual",
        scopeId: userId, stateKey: "last_event" }
    } });
    expect(state?.version).toBe(1n);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.artifact_created", resourceId: artifactId } })).toBe(1);
    expect(await prisma.continuityOperation.count({ where: { tenantId,
      action: "artifact.create", targetId: artifactId } })).toBe(1);

    await processArtifactIndexJob({ data: { tenantId, artifactId } });

    const after = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
    expect(after?.vectorized).toBe(true);
    expect(after?.chunkCount).toBeGreaterThan(0);
    const vectors = await prisma.vectorRecord.findMany({
      where: { tenantId, sourceTable: "artifacts", sourceId: { startsWith: artifactId } }
    });
    expect(vectors.length).toBe(after?.chunkCount);
  }, 30_000);

  it("job for a missing or non-text artifact is a no-op", async () => {
    await expect(
      processArtifactIndexJob({ data: { tenantId: "nope", artifactId: "art_missing" } })
    ).resolves.toBeUndefined();
  });

  it("indexes a default create and rejects changed content under the same artifact id", async () => {
    const tenantId = `aidx-create-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const input = { id: artifactId, tenantId, name: "indexed.md",
      artifactType: "doc" as const, mimeType: "text/markdown", content: "Original text",
      visibility: "private" as const, scope: { scopeType: "individual" as const,
        scopeId: userId }, storedBy: userId };
    await createArtifact(input);
    await processArtifactIndexJob({ data: { tenantId, artifactId } });
    expect((await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId } } })).vectorized).toBe(true);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "artifacts",
      sourceId: { startsWith: `${artifactId}:chunk:` } } })).toBe(1);
    await expect(createArtifact({ ...input, content: "Changed text" }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.artifact_created", resourceId: artifactId } })).toBe(1);
    expect((await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "individual",
        scopeId: userId, stateKey: "last_event" }
    } })).version).toBe(1n);
  });

  it("queues old legacy object keys for durable cleanup without rewriting the artifact", async () => {
    const tenantId = `aidx-legacy-${randomUUID().slice(0, 8)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await createArtifact({ id: artifactId, tenantId, name: "legacy.md",
      artifactType: "doc", mimeType: "text/markdown", content: "Current",
      visibility: "private", scope: { scopeType: "individual", scopeId: userId },
      storedBy: userId, index: false });
    const oldKey = `${tenantId}/artifacts/${artifactId}/revisions/old`;
    await putObject(oldKey, "Old", "text/markdown");
    const artifact = await prisma.artifact.update({ where: { tenantId_id: {
      tenantId, id: artifactId } }, data: { parsedMeta: {
      pendingStorageDeletes: [oldKey]
    } } });
    await queueLegacyArtifactStorageCleanup(tenantId, artifactId);
    expect(await prisma.continuityOutbox.count({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: oldKey, status: "pending" } })).toBe(1);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId } } })).updatedAt).toEqual(artifact.updatedAt);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
    await expect(getObjectBuffer(oldKey)).rejects.toThrow("stub storage: no object");
  });

  it("does not index an older object revision after the artifact changes", async () => {
    const tenantId = `aidx-stale-${randomUUID().slice(0, 8)}`;
    const artifactId = `art_${randomUUID().slice(0, 12)}`;
    const userId = `u_${randomUUID().slice(0, 12)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await createArtifact({ id: artifactId, tenantId, name: "changing.md",
      artifactType: "doc", mimeType: "text/markdown", content: "Old text",
      visibility: "private", scope: { scopeType: "individual", scopeId: userId },
      storedBy: userId, index: false });
    const original = await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId } } });
    const storageKey = `${tenantId}/artifacts/${artifactId}/revisions/${randomUUID()}`;
    await putObject(storageKey, "New text", "text/markdown");
    await prisma.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } },
      data: { storageKey } });
    await processArtifactIndexJob({ data: { tenantId, artifactId,
      storageKey: original.storageKey } });
    expect(await prisma.vectorRecord.count({ where: { tenantId,
      sourceTable: "artifacts", sourceId: { startsWith: `${artifactId}:chunk:` } } })).toBe(0);
    await processArtifactIndexJob({ data: { tenantId, artifactId, storageKey } });
    expect((await prisma.vectorRecord.findMany({ where: { tenantId,
      sourceTable: "artifacts", sourceId: { startsWith: `${artifactId}:chunk:` } } }))
      .map((row) => row.chunkText)).toContain("New text");
  });
});
