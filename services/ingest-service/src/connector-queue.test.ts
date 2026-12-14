import { describe, expect, it, beforeAll } from "vitest";
import { Redis } from "ioredis";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { createConnectorSyncQueue, enqueueSyncRoot, enqueueDueReconciles } from "./connector-queue.js";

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
    const jobs = await queue.getJobs(["waiting", "delayed"]);
    const mine = jobs.filter((j) => j.id === `root-${rootId}`);
    expect(mine).toHaveLength(1);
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
    const staleJob = await queue.getJob(`root-${staleRoot.id}`);
    expect(staleJob).toBeTruthy();
    const freshJob = await queue.getJob(`root-${freshRoot.id}`);
    expect(freshJob).toBeFalsy();
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }, 20_000);
});
