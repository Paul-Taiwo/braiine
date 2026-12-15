import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { prisma } from "@one-brain/db";
import {
  ConfluenceAdapter,
  ConnectorAuthError,
  GitHubAdapter,
  GoogleDriveAdapter,
  LinearAdapter,
  NotionAdapter,
  getAdapter,
  listAdapters,
  registerAdapter,
  type ConnectorAdapter
} from "@one-brain/connectors";
import { loadConnectionCredentials } from "./connector-credentials.js";
import { runSyncRoot } from "./connector-sync.js";

export const CONNECTOR_SYNC_QUEUE_NAME = "connector-sync";
export const RECONCILE_STALE_MS = 24 * 3600_000;

export interface ConnectorSyncJobData {
  syncRootId: string;
  runKind: "initial" | "webhook" | "reconcile" | "manual";
}

function builtinAdapters(): ConnectorAdapter[] {
  return [new NotionAdapter(), new GitHubAdapter(), new GoogleDriveAdapter(), new ConfluenceAdapter(), new LinearAdapter()];
}

export function registerBuiltinAdapters(): void {
  for (const adapter of builtinAdapters()) {
    if ((adapter.requiredEnv ?? []).every((name) => process.env[name])) registerAdapter(adapter);
  }
}

export function createConnectorSyncQueue(connection: Redis): Queue<ConnectorSyncJobData> {
  return new Queue<ConnectorSyncJobData>(CONNECTOR_SYNC_QUEUE_NAME, { connection });
}

export async function enqueueSyncRoot(
  queue: Queue<ConnectorSyncJobData>,
  syncRootId: string,
  runKind: ConnectorSyncJobData["runKind"]
): Promise<Job<ConnectorSyncJobData>> {
  return queue.add(
    "sync-root",
    { syncRootId, runKind },
    {
      deduplication: { id: `root-${syncRootId}`, keepLastIfActive: true },
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: 100,
      removeOnFail: 500
    }
  );
}

export async function enqueueDueReconciles(queue: Queue<ConnectorSyncJobData>): Promise<number> {
  let enqueued = 0;
  for (const kind of listAdapters()) {
    const cutoff = new Date(Date.now() - (getAdapter(kind).reconcileIntervalMs ?? RECONCILE_STALE_MS));
    const roots = await prisma.syncRoot.findMany({
      where: {
        deletedAt: null,
        connection: { kind, status: "active" },
        OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: cutoff } }]
      },
      select: { id: true }
    });
    for (const root of roots) {
      await enqueueSyncRoot(queue, root.id, "reconcile");
    }
    enqueued += roots.length;
  }
  return enqueued;
}

export async function processSyncJob(job: Job<ConnectorSyncJobData>): Promise<void> {
  const root = await prisma.syncRoot.findUnique({
    where: { id: job.data.syncRootId },
    include: { connection: true }
  });
  if (!root || root.deletedAt || root.connection.status !== "active") return;

  const adapter = getAdapter(root.connection.kind);

  try {
    const credentials = await loadConnectionCredentials(root.connection.id);
    const result = await runSyncRoot({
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
    if (result.failed > 0) {
      throw new Error(`PARTIAL_SYNC: ${result.failed} document(s) failed in ${result.runId}`);
    }
  } catch (err) {
    if (!(err instanceof ConnectorAuthError)) throw err;
    await prisma.connection.update({ where: { id: root.connection.id }, data: { status: "auth_error" } });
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
