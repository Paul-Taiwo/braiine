import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import {
  createConnectorSyncQueue,
  enqueueSyncRoot,
  type ConnectorSyncJobData,
} from '@one-brain/ingest-service';

@Injectable()
export class SyncEnqueuerService implements OnModuleDestroy {
  private redis?: Redis;
  private queue?: Queue<ConnectorSyncJobData>;

  private getQueue(): Queue<ConnectorSyncJobData> {
    if (!this.queue) {
      const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
      this.redis = new Redis(url, { maxRetriesPerRequest: null });
      this.queue = createConnectorSyncQueue(this.redis);
    }
    return this.queue;
  }

  async enqueueSyncRoot(syncRootId: string, runKind: ConnectorSyncJobData['runKind']): Promise<void> {
    await enqueueSyncRoot(this.getQueue(), syncRootId, runKind);
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
    await this.redis?.quit();
  }
}
