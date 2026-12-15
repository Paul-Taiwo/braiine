import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Queue, QueueEvents, Worker } from "bullmq";
import { Redis } from "ioredis";

const fixture = vi.hoisted(() => ({
  findRoot: vi.fn(),
  runSyncRoot: vi.fn(),
  updateConnection: vi.fn()
}));

vi.mock("@one-brain/db", () => ({ prisma: {
  syncRoot: { findUnique: fixture.findRoot },
  connection: { update: fixture.updateConnection }
} }));
vi.mock("@one-brain/connectors", () => ({
  getAdapter: () => ({}), listAdapters: () => [], registerAdapter: vi.fn(),
  NotionAdapter: class {}, GitHubAdapter: class {}, GoogleDriveAdapter: class {}, ConfluenceAdapter: class {},
  LinearAdapter: class {}, ConnectorAuthError: class extends Error {}
}));
vi.mock("./connector-credentials.js", () => ({ loadConnectionCredentials: async () => ({ accessToken: "t" }) }));
vi.mock("./connector-sync.js", () => ({ runSyncRoot: fixture.runSyncRoot }));

import { enqueueSyncRoot, processSyncJob, type ConnectorSyncJobData } from "./connector-queue.js";
import { ConnectorAuthError } from "@one-brain/connectors";

beforeEach(() => {
  fixture.findRoot.mockReset();
  fixture.runSyncRoot.mockReset();
  fixture.updateConnection.mockReset();
});

describe("connector worker retry", () => {
  it("retries a partial root after healthy documents have completed", async () => {
    fixture.findRoot.mockResolvedValue({ id: "root", tenantId: "tenant", externalId: "source",
      title: "Source", extractFacts: true, folderId: "folder", deletedAt: null,
      connection: { id: "connection", kind: "fake", status: "active", credentialsEncrypted: "encrypted" } });
    fixture.runSyncRoot.mockResolvedValue({ runId: "run", created: 1, updated: 0,
      deleted: 1, skipped: 1, failed: 1 });
    await expect(processSyncJob({ data: { syncRootId: "root", runKind: "manual" } } as never))
      .rejects.toThrow("PARTIAL_SYNC");
    expect(fixture.updateConnection).not.toHaveBeenCalled();
  });
});

describe("connector worker auth failures", () => {
  const liveRoot = { id: "root", tenantId: "tenant", externalId: "source", title: "Source", extractFacts: false,
    folderId: "folder", deletedAt: null,
    connection: { id: "connection", kind: "fake", status: "active", credentialsEncrypted: "encrypted" } };

  it("asks for re-authentication only when the source reports a sign-in failure", async () => {
    fixture.findRoot.mockResolvedValue(liveRoot);
    fixture.runSyncRoot.mockRejectedValue(new ConnectorAuthError("Google Drive API 401 on /files: invalid credentials"));
    await processSyncJob({ data: { syncRootId: "root", runKind: "manual" } } as never);
    expect(fixture.updateConnection).toHaveBeenCalledWith({ where: { id: "connection" }, data: { status: "auth_error" } });
  });

  it("retries a 403 that is not a sign-in failure instead of asking for re-authentication", async () => {
    fixture.findRoot.mockResolvedValue(liveRoot);
    fixture.runSyncRoot.mockRejectedValue(new Error("Google Drive API 403 on /files: rateLimitExceeded"));
    await expect(processSyncJob({ data: { syncRootId: "root", runKind: "manual" } } as never)).rejects.toThrow("403");
    expect(fixture.updateConnection).not.toHaveBeenCalled();
  });
});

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

describe.skipIf(!redisUp)("connector worker Redis retry", () => {
  it("runs one follow-up sync when a webhook arrives during an active sync", async () => {
    fixture.findRoot.mockResolvedValue({ id: "root", tenantId: "tenant", externalId: "source",
      title: "Source", extractFacts: true, folderId: "folder", deletedAt: null,
      connection: { id: "connection", kind: "fake", status: "active", credentialsEncrypted: "encrypted" } });
    let releaseFirst!: () => void;
    const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const result = { runId: "run", created: 0, updated: 1, deleted: 0, skipped: 0, failed: 0 };
    fixture.runSyncRoot.mockImplementationOnce(async () => {
      await firstMayFinish;
      return result;
    }).mockResolvedValue(result);
    const queueName = `connector-active-${randomUUID()}`;
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue<ConnectorSyncJobData>(queueName, { connection });
    const events = new QueueEvents(queueName, { connection: connection.duplicate() });
    const worker = new Worker<ConnectorSyncJobData>(queueName, processSyncJob,
      { connection: connection.duplicate(), concurrency: 2 });
    try {
      await events.waitUntilReady();
      await worker.waitUntilReady();
      await enqueueSyncRoot(queue, "root", "initial");
      await vi.waitFor(() => expect(fixture.runSyncRoot).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      await enqueueSyncRoot(queue, "root", "webhook");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fixture.runSyncRoot).toHaveBeenCalledTimes(1);
      releaseFirst();
      await vi.waitFor(() => expect(fixture.runSyncRoot).toHaveBeenCalledTimes(2), { timeout: 2_000 });
      expect(fixture.runSyncRoot.mock.calls.map(([args]) => args.runKind)).toEqual(["initial", "webhook"]);
    } finally {
      releaseFirst();
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await connection.quit();
    }
  }, 20_000);

  it("runs a later webhook for a root after its prior sync completed", async () => {
    fixture.findRoot.mockResolvedValue({ id: "root", tenantId: "tenant", externalId: "source",
      title: "Source", extractFacts: true, folderId: "folder", deletedAt: null,
      connection: { id: "connection", kind: "fake", status: "active", credentialsEncrypted: "encrypted" } });
    fixture.runSyncRoot.mockResolvedValue({ runId: "run", created: 0, updated: 1,
      deleted: 0, skipped: 0, failed: 0 });
    const queueName = `connector-webhook-${randomUUID()}`;
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue<ConnectorSyncJobData>(queueName, { connection });
    const events = new QueueEvents(queueName, { connection: connection.duplicate() });
    const worker = new Worker<ConnectorSyncJobData>(queueName, processSyncJob,
      { connection: connection.duplicate() });
    try {
      await events.waitUntilReady();
      await worker.waitUntilReady();
      const first = await enqueueSyncRoot(queue, "root", "initial");
      await first.waitUntilFinished(events, 10_000);
      await enqueueSyncRoot(queue, "root", "webhook");
      await vi.waitFor(() => expect(fixture.runSyncRoot).toHaveBeenCalledTimes(2), { timeout: 2_000 });
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await connection.quit();
    }
  }, 20_000);

  it("retries a partial sync job and completes after the failed document succeeds", async () => {
    fixture.findRoot.mockResolvedValue({ id: "root", tenantId: "tenant", externalId: "source",
      title: "Source", extractFacts: true, folderId: "folder", deletedAt: null,
      connection: { id: "connection", kind: "fake", status: "active", credentialsEncrypted: "encrypted" } });
    fixture.runSyncRoot.mockResolvedValueOnce({ runId: "first", created: 1, updated: 0,
      deleted: 1, skipped: 1, failed: 1 }).mockResolvedValueOnce({ runId: "second",
      created: 1, updated: 0, deleted: 0, skipped: 1, failed: 0 });
    const queueName = `connector-retry-${randomUUID()}`;
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue<ConnectorSyncJobData>(queueName, { connection });
    const events = new QueueEvents(queueName, { connection: connection.duplicate() });
    const worker = new Worker<ConnectorSyncJobData>(queueName, processSyncJob,
      { connection: connection.duplicate() });
    const failures: string[] = [];
    worker.on("failed", (_job, error) => failures.push(error.message));
    worker.on("error", (error) => failures.push(error.message));
    try {
      await events.waitUntilReady();
      await worker.waitUntilReady();
      const job = await queue.add("sync-root", { syncRootId: "root", runKind: "manual" },
        { attempts: 2 });
      try {
        await job.waitUntilFinished(events, 10_000);
      } catch (error) {
        throw new Error(`${String((error as Error).message)}; state=${await job.getState()}; calls=${fixture.runSyncRoot.mock.calls.length}; failures=${failures.join("|")}`);
      }
      expect(fixture.runSyncRoot).toHaveBeenCalledTimes(2);
      expect((await queue.getJob(job.id!))?.attemptsMade).toBe(2);
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await connection.quit();
    }
  }, 20_000);
});
