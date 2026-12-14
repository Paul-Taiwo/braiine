import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { prisma } from "@one-brain/db";
import { getObject } from "@one-brain/storage";
import { indexArtifactChunks } from "./artifact.js";

export const ARTIFACT_INDEX_QUEUE_NAME = "artifact-index";

export interface ArtifactIndexJobData {
  tenantId: string;
  artifactId: string;
}

export function createArtifactIndexQueue(connection: Redis): Queue<ArtifactIndexJobData> {
  return new Queue<ArtifactIndexJobData>(ARTIFACT_INDEX_QUEUE_NAME, { connection });
}

export async function enqueueArtifactIndex(
  queue: Queue<ArtifactIndexJobData>,
  data: ArtifactIndexJobData
): Promise<void> {
  await queue.add("index-artifact", data, {
    jobId: `art-${data.artifactId}`,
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
    select: { storageKey: true, mimeType: true }
  });
  if (!artifact) return;
  if (!artifact.mimeType.startsWith("text/")) return;

  const { body } = await getObject(artifact.storageKey);
  const chunkCount = await indexArtifactChunks({ artifactId, tenantId, content: body });
  await prisma.artifact.update({
    where: { tenantId_id: { tenantId, id: artifactId } },
    data: { vectorized: true, chunkCount }
  });
  console.log(`[artifact-index] indexed ${artifactId}: ${chunkCount} chunks`);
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
