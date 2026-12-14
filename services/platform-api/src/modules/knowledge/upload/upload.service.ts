import { Injectable, BadRequestException, OnModuleDestroy, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { putObject } from '@one-brain/storage';
import { UPLOAD_QUEUE_NAME, isSupportedMimeType, mimeTypeFromExtension, type UploadJobData } from '@one-brain/ingest-service';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import type { UploadOptionsDto, UploadResponseDto, UploadStatusDto } from './upload.dto.js';

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

// Client-controlled filenames must never shape the storage key — a name like
// "../../otherTenant/x" could otherwise escape the tenant prefix on path-style S3.
function sanitizeFileName(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'upload';
}

@Injectable()
export class UploadService implements OnModuleDestroy {
  private readonly logger = new Logger(UploadService.name);
  private queue: Queue<UploadJobData> | null = null;
  private redis: Redis | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private getQueue(): Queue<UploadJobData> {
    if (!this.queue) {
      const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
      this.redis = new Redis(url, { maxRetriesPerRequest: null });
      this.queue = new Queue<UploadJobData>(UPLOAD_QUEUE_NAME, { connection: this.redis });
    }
    return this.queue;
  }

  async uploadDocument(
    tenantId: string,
    userId: string,
    file: Express.Multer.File,
    options: UploadOptionsDto,
  ): Promise<UploadResponseDto> {
    if (file.size > MAX_FILE_SIZE) {
      throw new BadRequestException(`File exceeds maximum size of ${MAX_FILE_SIZE / 1024 / 1024} MB`);
    }

    const mime = isSupportedMimeType(file.mimetype)
      ? file.mimetype
      : mimeTypeFromExtension(file.originalname);

    if (!mime) {
      throw new BadRequestException(
        `Unsupported file type: ${file.mimetype}. Accepted: .pdf, .docx, .md, .txt, .csv, .json`,
      );
    }

    const uploadId = `upload_${randomUUID()}`;
    const storageKey = `${tenantId}/uploads/${uploadId}/${sanitizeFileName(file.originalname)}`;

    await putObject(storageKey, file.buffer, mime);

    await this.prisma.client.documentUpload.create({
      data: {
        id: uploadId,
        tenantId,
        userId,
        originalName: file.originalname,
        mimeType: mime,
        sizeBytes: file.size,
        storageKey,
        status: 'queued',
        extractText: true,
        runLlmExtraction: options.runLlmExtraction ?? false,
      },
    });

    await this.getQueue().add('process', {
      uploadId,
      tenantId,
      userId,
      storageKey,
      mimeType: mime,
      originalName: options.artifactName ?? file.originalname,
      extractText: true,
      runLlmExtraction: options.runLlmExtraction ?? false,
      scopeType: options.scopeType,
      scopeId: options.scopeId,
      visibility: options.visibility,
      folderId: options.folderId,
      path: options.path,
    });

    return { uploadId, status: 'queued' };
  }

  async getUploadStatus(tenantId: string, uploadId: string): Promise<UploadStatusDto> {
    const row = await this.prisma.client.documentUpload.findFirst({
      where: { id: uploadId, tenantId },
    });

    if (!row) throw new BadRequestException('Upload not found');

    return {
      id: row.id,
      status: row.status,
      originalName: row.originalName,
      mimeType: row.mimeType,
      sizeBytes: Number(row.sizeBytes),
      artifactId: row.artifactId,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async replaceFile(
    tenantId: string,
    userId: string,
    artifactId: string,
    file: Express.Multer.File,
    options: UploadOptionsDto,
  ): Promise<UploadResponseDto> {
    if (file.size > MAX_FILE_SIZE) {
      throw new BadRequestException(`File exceeds maximum size of ${MAX_FILE_SIZE / 1024 / 1024} MB`);
    }

    const existing = await this.prisma.client.artifact.findFirst({ where: { id: artifactId, tenantId } });
    if (!existing) throw new BadRequestException('Artifact not found');

    const mime = isSupportedMimeType(file.mimetype)
      ? file.mimetype
      : mimeTypeFromExtension(file.originalname);

    if (!mime) {
      throw new BadRequestException(
        `Unsupported file type: ${file.mimetype}. Accepted: .pdf, .docx, .md, .txt, .csv, .json`,
      );
    }

    const uploadId = `upload_${randomUUID()}`;
    const storageKey = `${tenantId}/uploads/${uploadId}/${sanitizeFileName(file.originalname)}`;
    await putObject(storageKey, file.buffer, mime);

    await this.prisma.client.documentUpload.create({
      data: {
        id: uploadId,
        tenantId,
        userId,
        originalName: file.originalname,
        mimeType: mime,
        sizeBytes: file.size,
        storageKey,
        status: 'queued',
        artifactId,
        extractText: true,
        runLlmExtraction: options.runLlmExtraction ?? false,
      },
    });

    await this.getQueue().add('process', {
      uploadId,
      tenantId,
      userId,
      storageKey,
      mimeType: mime,
      originalName: options.artifactName ?? file.originalname,
      extractText: true,
      runLlmExtraction: options.runLlmExtraction ?? false,
      scopeType: options.scopeType,
      scopeId: options.scopeId,
      visibility: options.visibility,
      folderId: existing.folderId ?? undefined,
      replaceArtifactId: artifactId,
    });

    return { uploadId, status: 'queued' };
  }

  async onModuleDestroy() {
    await this.queue?.close();
    await this.redis?.quit();
  }
}
