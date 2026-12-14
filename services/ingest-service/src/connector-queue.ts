import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { prisma } from "@one-brain/db";
import { getAdapter, decrypt, registerAdapter, NotionAdapter, type ConnectorCredentials } from "@one-brain/connectors";
import { runSyncRoot } from "./connector-sync.js";

export const CONNECTOR_SYNC_QUEUE_NAME = "connector-sync";
export const RECONCILE_STALE_MS = 24 * 3600_000;

export interface ConnectorSyncJobData {
  syncRootId: string;
  runKind: "initial" | "webhook" | "reconcile" | "manual";
}

export function registerBuiltinAdapters(): void {
  registerAdapter(new NotionAdapter());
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
      // One pending job per root: a storm of webhook events collapses into one sync.
      jobId: `root-${syncRootId}`,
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
      root: {
        id: root.id,
        externalId: root.externalId,
        title: root.title,
        extractFacts: root.extractFacts,
        folderId: root.folderId
      },
      runKind: job.data.runKind
    });
  } catch (err) {
    const message = (err as Error).message ?? "";
    // Revoked credentials: pause the connection instead of retry-looping the source.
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
