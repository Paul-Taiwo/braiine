import { Injectable, Logger } from '@nestjs/common';
import { getObject } from '@one-brain/storage';
import { RedisService } from '../redis/redis.service.js';

const CACHE_TTL = 1800; // 30 minutes
const KEY_PREFIX = 'content:';

@Injectable()
export class ContentCacheService {
  private readonly logger = new Logger(ContentCacheService.name);

  constructor(private readonly redis: RedisService) {}

  async getContent(storageKey: string): Promise<string> {
    if (!storageKey) return '';

    const cacheKey = `${KEY_PREFIX}${storageKey}`;

    // Try Redis first
    try {
      const cached = await this.redis.client.get(cacheKey);
      if (cached !== null) return cached;
    } catch {
      this.logger.warn('Redis read failed, falling back to S3');
    }

    // Cache miss — read from S3
    const { body } = await getObject(storageKey);

    // Write to cache (non-blocking, non-fatal)
    this.redis.client.set(cacheKey, body, 'EX', CACHE_TTL).catch(() => {
      this.logger.warn('Redis cache write failed');
    });

    return body;
  }

  async invalidate(storageKey: string): Promise<void> {
    if (!storageKey) return;
    try {
      await this.redis.client.del(`${KEY_PREFIX}${storageKey}`);
    } catch {
      this.logger.warn('Redis cache invalidation failed');
    }
  }
}
