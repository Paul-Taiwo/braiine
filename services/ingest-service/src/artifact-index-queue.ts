import { Queue, Worker, type Job } from "bullmq";
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { commitArtifactIndex } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { getObject } from "@one-brain/storage";
import { prepareArtifactChunks } from "./artifact.js";

export const ARTIFACT_INDEX_QUEUE_NAME = "artifact-index";

export interface ArtifactIndexJobData {
  tenantId: string;
  artifactId: string;
  storageKey?: string;
}

export function createArtifactIndexQueue(connection: Redis): Queue<ArtifactIndexJobData> {
  return new Queue<ArtifactIndexJobData>(ARTIFACT_INDEX_QUEUE_NAME, { connection });
}

export async function enqueueArtifactIndex(
  queue: Queue<ArtifactIndexJobData>,
  data: ArtifactIndexJobData
): Promise<void> {
  await queue.add("index-artifact", data, {
    jobId: data.storageKey
      ? `art-${data.artifactId}-${createHash("sha256").update(data.storageKey).digest("hex").slice(0, 20)}`
      : `art-${data.artifactId}`,
    attempts: 5,
    backoff: { type: "exponential", delay: 5_000 },
    removeOnComplete: 200,
    removeOnFail: 500
  });
}

export async function processArtifactIndexJob(job: Job<ArtifactIndexJobData> | { data: ArtifactIndexJobData }): Promise<void> {
  const { tenantId, artifactId } = job.data;
  const artifact = await prisma.artifact.findUnique({
    where: { tenantId_id: { tenantId, id: artifactId } },
    select: { storageKey: true, mimeType: true, visibility: true }
  });
  if (!artifact) return;
  if (artifact.visibility === "archived") return;
  if (!artifact.mimeType.startsWith("text/")) return;
  if (job.data.storageKey && job.data.storageKey !== artifact.storageKey) return;

  const { body } = await getObject(artifact.storageKey);
  const chunks = await prepareArtifactChunks({ artifactId, tenantId, content: body });
  const applied = await commitArtifactIndex({ tenantId, artifactId,
    storageKey: artifact.storageKey, chunks });
  if (applied) console.log(`[artifact-index] indexed ${artifactId}: ${chunks.length} chunks`);
}

export function startArtifactIndexWorker(connection: Redis): Worker<ArtifactIndexJobData> {
  const worker = new Worker<ArtifactIndexJobData>(ARTIFACT_INDEX_QUEUE_NAME, processArtifactIndexJob, {
    connection,
    concurrency: 3
  });
  worker.on("failed", (job, err) => {
    console.error(`[artifact-index] job ${job?.id} failed:`, err.message);
  });
  return worker;
}
