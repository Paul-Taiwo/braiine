import { createServer } from "node:http";
import { Redis } from "ioredis";
import { dispatchArtifactOutbox, drainVectorOutbox } from "@one-brain/continuity-writes";
import { deleteObject } from "@one-brain/storage";
import { startUploadWorker } from "./upload-queue.js";
import { processConsolidationQueue } from "./consolidator.js";
import { createConnectorSyncQueue, enqueueDueReconciles, startConnectorSyncWorker, registerBuiltinAdapters } from "./connector-queue.js";
import { createArtifactIndexQueue, enqueueArtifactIndex, startArtifactIndexWorker } from "./artifact-index-queue.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });

const worker = startUploadWorker(connection);

registerBuiltinAdapters();
const connectorQueue = createConnectorSyncQueue(connection);
const connectorWorker = startConnectorSyncWorker(connection);
const artifactIndexQueue = createArtifactIndexQueue(connection);
const artifactIndexWorker = startArtifactIndexWorker(connection);

console.log(`[upload-worker] listening on queue (redis: ${REDIS_URL})`);
console.log(`[connector-sync] worker listening`);
console.log(`[artifact-index] worker listening`);

const RECONCILE_INTERVAL_MS = 5 * 60_000;
const reconcileTimer = setInterval(() => {
  enqueueDueReconciles(connectorQueue).catch((err: unknown) => {
    console.error("[connector-reconcile] failed:", (err as Error).message);
  });
}, RECONCILE_INTERVAL_MS);
reconcileTimer.unref();

const SWEEP_INTERVAL_MS = 30_000;
const sweepTimer = setInterval(() => {
  processConsolidationQueue({ maxJobs: 50 }).catch((err: unknown) => {
    console.error("[consolidator-sweeper] failed:", (err as Error).message);
  });
}, SWEEP_INTERVAL_MS);
sweepTimer.unref();

let artifactDrainRunning = false;
const dispatchArtifactJobs = async () => {
  if (artifactDrainRunning) return;
  artifactDrainRunning = true;
  try {
    await dispatchArtifactOutbox({
      enqueueIndex: async (tenantId, artifactId, storageKey) => enqueueArtifactIndex(artifactIndexQueue,
        { tenantId, artifactId, storageKey }),
      deleteObject,
      maxJobs: 50,
    });
  } catch (error) {
    console.error("[artifact-outbox] failed:", (error as Error).message);
  } finally {
    artifactDrainRunning = false;
  }
};
void dispatchArtifactJobs();
const artifactOutboxTimer = setInterval(dispatchArtifactJobs, 250);
artifactOutboxTimer.unref();

let vectorDrainRunning = false;
const dispatchVectorJobs = async () => {
  if (vectorDrainRunning) return;
  vectorDrainRunning = true;
  try {
    await drainVectorOutbox({ maxJobs: 256 });
  } catch (error) {
    console.error("[vector-outbox] failed:", (error as Error).message);
  } finally {
    vectorDrainRunning = false;
  }
};
void dispatchVectorJobs();
const vectorOutboxTimer = setInterval(dispatchVectorJobs, 250);
vectorOutboxTimer.unref();

const HEALTH_PORT = Number(process.env.PORT ?? "8080");
const healthServer = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, queues: ["document-upload", "connector-sync", "artifact-index"] }));
    return;
  }
  res.writeHead(404);
  res.end();
});
healthServer.listen(HEALTH_PORT, "0.0.0.0", () => {
  console.log(`[worker] health on :${HEALTH_PORT}/healthz`);
});

async function shutdown() {
  console.log("[upload-worker] shutting down...");
  clearInterval(sweepTimer);
  clearInterval(artifactOutboxTimer);
  clearInterval(vectorOutboxTimer);
  clearInterval(reconcileTimer);
  healthServer.close();
  await connectorWorker.close();
  await artifactIndexWorker.close();
  await artifactIndexQueue.close();
  await connectorQueue.close();
  await worker.close();
  await connection.quit();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
