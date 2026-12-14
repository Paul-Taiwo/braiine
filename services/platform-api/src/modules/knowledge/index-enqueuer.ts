import { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import {
  createArtifactIndexQueue,
  enqueueArtifactIndex,
  type ArtifactIndexJobData,
} from '@one-brain/ingest-service';

let redis: Redis | undefined;
let queue: Queue<ArtifactIndexJobData> | undefined;

export type IndexEnqueuer = (tenantId: string, artifactId: string, storageKey?: string) => Promise<void>;

export const enqueueArtifactIndexJob: IndexEnqueuer = async (tenantId, artifactId, storageKey) => {
  if (!queue) {
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
    redis = new Redis(url, { maxRetriesPerRequest: null });
    queue = createArtifactIndexQueue(redis);
  }
  await enqueueArtifactIndex(queue, { tenantId, artifactId, storageKey });
};

export async function closeIndexEnqueuer(): Promise<void> {
  await queue?.close();
  await redis?.quit();
  queue = undefined;
  redis = undefined;
}
