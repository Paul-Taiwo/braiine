import { Injectable, BadRequestException, NotFoundException, OnModuleDestroy, Logger } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { putObject, getSignedUrl } from '@one-brain/storage';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { EmailService } from '../../auth/email/email.service.js';

const EXPORT_QUEUE = 'data-export';
const EXPORT_TTL_DAYS = 7;

export type ExportJobData = {
  exportId: string;
  tenantId: string;
  userId: string;
  userEmail: string;
  userName: string;
};

type ExportStatus = {
  id: string;
  status: 'queued' | 'processing' | 'done' | 'failed';
  downloadUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  ownerUserId: string;
  ownerTenantId: string;
  storageKey: string | null;
};

export type PublicExportStatus = Omit<ExportStatus, 'ownerUserId' | 'ownerTenantId' | 'storageKey'>;

@Injectable()
export class ExportService implements OnModuleDestroy {
  private readonly logger = new Logger(ExportService.name);
  private queue: Queue<ExportJobData> | null = null;
  private worker: Worker<ExportJobData> | null = null;
  private redis: Redis | null = null;
  private readonly statusMap = new Map<string, ExportStatus>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  private ensureQueue(): Queue<ExportJobData> {
    if (!this.queue) {
      const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
      this.redis = new Redis(url, { maxRetriesPerRequest: null });
      this.queue = new Queue<ExportJobData>(EXPORT_QUEUE, { connection: this.redis });
      this.worker = new Worker<ExportJobData>(EXPORT_QUEUE, (job) => this.processExport(job), {
        connection: new Redis(url, { maxRetriesPerRequest: null }),
        concurrency: 2,
      });
      this.worker.on('failed', (job, err) => {
        if (!job) return;
        this.logger.error(`Export ${job.data.exportId} failed: ${err.message}`);
        this.statusMap.set(job.data.exportId, {
          ...this.statusMap.get(job.data.exportId)!,
          status: 'failed',
          errorMessage: err.message.slice(0, 500),
        });
      });
    }
    return this.queue;
  }

  async requestExport(tenantId: string, userId: string, userEmail: string, userName: string): Promise<{ exportId: string; status: string }> {
    const exportId = `export_${randomUUID()}`;

    this.statusMap.set(exportId, {
      id: exportId,
      status: 'queued',
      downloadUrl: null,
      errorMessage: null,
      createdAt: new Date().toISOString(),
      ownerUserId: userId,
      ownerTenantId: tenantId,
      storageKey: null,
    });

    await this.ensureQueue().add('process', { exportId, tenantId, userId, userEmail, userName });
    return { exportId, status: 'queued' };
  }

  private requireOwnedExport(exportId: string, requesterUserId: string): ExportStatus {
    const status = this.statusMap.get(exportId);
    // A missing export and one owned by someone else are indistinguishable so a
    // caller cannot probe other users' export ids (IDOR).
    if (!status || status.ownerUserId !== requesterUserId) throw new NotFoundException('Export not found');
    return status;
  }

  getExportStatus(exportId: string, requesterUserId: string): PublicExportStatus {
    const s = this.requireOwnedExport(exportId, requesterUserId);
    return { id: s.id, status: s.status, downloadUrl: s.downloadUrl, errorMessage: s.errorMessage, createdAt: s.createdAt };
  }

  async getDownloadUrl(exportId: string, requesterUserId: string): Promise<string> {
    const status = this.requireOwnedExport(exportId, requesterUserId);
    if (status.status !== 'done' || !status.storageKey) {
      throw new BadRequestException('Export not ready');
    }
    return getSignedUrl(status.storageKey, 300);
  }

  private async processExport(job: Job<ExportJobData>): Promise<void> {
    const { exportId, tenantId, userId, userEmail, userName } = job.data;

    this.statusMap.set(exportId, { ...this.statusMap.get(exportId)!, status: 'processing' });

    const [facts, decisions, tasks, conventions, artifacts, events] = await Promise.all([
      this.prisma.client.fact.findMany({
        where: { tenantId },
        select: { id: true, key: true, valueJson: true, confidence: true, category: true, memoryTier: true, storedBy: true, sourceRef: true, createdAt: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
        take: 10000,
      }),
      this.prisma.client.decision.findMany({
        where: { tenantId },
        select: { id: true, title: true, rationale: true, status: true, ownerId: true, sourceRef: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      }),
      this.prisma.client.task.findMany({
        where: { tenantId },
        select: { id: true, title: true, status: true, assigneeId: true, dueAt: true, sourceRef: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      }),
      this.prisma.client.convention.findMany({
        where: { tenantId },
        select: { id: true, key: true, value: true, scopeType: true, scopeId: true, source: true },
        orderBy: [{ commitOrder: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],
        take: 5000,
      }),
      this.prisma.client.artifact.findMany({
        where: { tenantId },
        select: { id: true, name: true, artifactType: true, description: true, mimeType: true, sizeBytes: true, visibility: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      }),
      this.prisma.client.eventLog.findMany({
        where: { tenantId, eventType: { not: { startsWith: 'tool_call.' } } },
        select: { id: true, eventType: true, actorId: true, scopeType: true, scopeId: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 10000,
      }),
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      tenantId,
      exportedBy: userId,
      counts: {
        facts: facts.length,
        decisions: decisions.length,
        tasks: tasks.length,
        conventions: conventions.length,
        artifacts: artifacts.length,
        events: events.length,
      },
      facts: facts.map((f) => ({ ...f, confidence: f.confidence?.toNumber() ?? null, createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString() })),
      decisions: decisions.map((d) => ({ ...d, createdAt: d.createdAt.toISOString() })),
      tasks: tasks.map((t) => ({ ...t, dueAt: t.dueAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })),
      conventions,
      artifacts: artifacts.map((a) => ({ ...a, sizeBytes: Number(a.sizeBytes), createdAt: a.createdAt.toISOString() })),
      events: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };

    const json = JSON.stringify(exportData, null, 2);
    const storageKey = `${tenantId}/exports/${exportId}.json`;
    await putObject(storageKey, json, 'application/json');

    const baseUrl = process.env.API_BASE_URL ?? 'http://localhost:4010';
    // The emailed link points at our API endpoint, which presigns `storageKey` at
    // download time — it is NOT the S3 object URL, so /download does not redirect to itself.
    const downloadUrl = `${baseUrl}/settings/export/${exportId}/download`;

    this.statusMap.set(exportId, { ...this.statusMap.get(exportId)!, status: 'done', downloadUrl, storageKey });

    try {
      await this.emailService.sendDataExport(userEmail, userName || 'there', downloadUrl, `${EXPORT_TTL_DAYS} days`);
    } catch (err) {
      this.logger.error(`Failed to send export email to ${userEmail}: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
    await this.redis?.quit();
  }
}
