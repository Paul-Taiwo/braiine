import { describe, expect, it, beforeAll } from "vitest";
import { Redis } from "ioredis";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { FakeAdapter, clearAdapters, registerAdapter } from "@one-brain/connectors";
import { createConnectorSyncQueue, enqueueSyncRoot, enqueueDueReconciles } from "./connector-queue.js";

async function queuedFor(queue: ReturnType<typeof createConnectorSyncQueue>, rootId: string) {
  const jobs = await queue.getJobs(["waiting", "delayed", "active"]);
  return jobs.filter((job) => job.data.syncRootId === rootId);
}

class PolledAdapter extends FakeAdapter {
  override readonly kind = "fake-polled";
  readonly reconcileIntervalMs = 15 * 60_000;
}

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
  clearAdapters();
  registerAdapter(new FakeAdapter());
  registerAdapter(new PolledAdapter());
});

describe.skipIf(!redisUp)("connector sync queue", () => {
  it("dedupes pending jobs for the same root", async () => {
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = createConnectorSyncQueue(connection);
    const rootId = `root-dedupe-${randomUUID().slice(0, 8)}`;
    await enqueueSyncRoot(queue, rootId, "webhook");
    await enqueueSyncRoot(queue, rootId, "webhook");
    await enqueueSyncRoot(queue, rootId, "webhook");
    expect(await queuedFor(queue, rootId)).toHaveLength(1);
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
      data: {
        id: `root_stale_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id,
        externalId: "a", title: "A", rootType: "page",
        lastSyncedAt: new Date(Date.now() - 48 * 3600_000)
      }
    });
    const freshRoot = await prisma.syncRoot.create({
      data: {
        id: `root_fresh_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id,
        externalId: "b", title: "B", rootType: "page", lastSyncedAt: new Date()
      }
    });
    const enqueued = await enqueueDueReconciles(queue);
    expect(enqueued).toBeGreaterThanOrEqual(1);
    expect(await queuedFor(queue, staleRoot.id)).toHaveLength(1);
    expect(await queuedFor(queue, freshRoot.id)).toHaveLength(0);
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }, 20_000);

  it("enqueueDueReconciles uses each source's own polling interval", async () => {
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = createConnectorSyncQueue(connection);
    const tenantId = `q-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60_000);
    const rootFor = async (kind: string) => {
      const conn = await prisma.connection.create({
        data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind, credentialsEncrypted: "x", createdBy: "u1" }
      });
      return prisma.syncRoot.create({
        data: { id: `root_${kind}_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id,
          externalId: "a", title: "A", rootType: "page", lastSyncedAt: twentyMinutesAgo }
      });
    };
    const polledRoot = await rootFor("fake-polled");
    const dailyRoot = await rootFor("fake");
    await enqueueDueReconciles(queue);
    expect(await queuedFor(queue, polledRoot.id)).toHaveLength(1);
    expect(await queuedFor(queue, dailyRoot.id)).toHaveLength(0);
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }, 20_000);
});
