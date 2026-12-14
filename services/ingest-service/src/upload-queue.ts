import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { getObjectBuffer, putObject } from "@one-brain/storage";
import { extractText, isSupportedMimeType } from "./text-extractor.js";
import { createArtifact, indexArtifactChunks, parseSkillFrontmatter } from "./artifact.js";
import { extractFromText } from "./ingest.js";
import { upsertFact } from "./writes.js";
import { upsertDecision, upsertTask } from "./db.js";
import { createHash } from "node:crypto";

export const UPLOAD_QUEUE_NAME = "document-upload";

export type UploadJobData = {
  uploadId: string;
  tenantId: string;
  userId: string;
  storageKey: string;
  mimeType: string;
  originalName: string;
  extractText: boolean;
  runLlmExtraction: boolean;
  scopeType?: string;
  scopeId?: string;
  visibility?: string;
  folderId?: string;
  path?: string;
  replaceArtifactId?: string;
};

export function createUploadQueue(connection: Redis): Queue<UploadJobData> {
  return new Queue<UploadJobData>(UPLOAD_QUEUE_NAME, { connection });
}

async function processUploadJob(job: Job<UploadJobData>): Promise<void> {
  const { uploadId, tenantId, userId, storageKey, mimeType, originalName } = job.data;

  await prisma.documentUpload.update({
    where: { id: uploadId },
    data: { status: "processing" },
  });

  if (!isSupportedMimeType(mimeType)) {
    await prisma.documentUpload.update({
      where: { id: uploadId },
      data: { status: "failed", errorMessage: `Unsupported file type: ${mimeType}` },
    });
    return;
  }

  const { body: fileBuffer } = await getObjectBuffer(storageKey);
  const text = await extractText(fileBuffer, mimeType);

  if (text.length === 0) {
    await prisma.documentUpload.update({
      where: { id: uploadId },
      data: { status: "failed", errorMessage: "No text could be extracted from this document. For scanned PDFs, use a searchable PDF." },
    });
    return;
  }

  const isReplace = !!job.data.replaceArtifactId;
  const artifactId = job.data.replaceArtifactId ?? `art_${uploadId}`;
  const scopeType = job.data.scopeType ?? "individual";
  const scopeId = job.data.scopeId ?? userId;
  const visibility = job.data.visibility ?? "private";

  if (isReplace) {
    const storageKey = `${tenantId}/artifacts/${artifactId}/${originalName}`;
    await putObject(storageKey, text, "text/markdown");
    const parsedMeta = parseSkillFrontmatter(text);
    await prisma.artifact.update({
      where: { tenantId_id: { tenantId, id: artifactId } },
      data: {
        name: originalName,
        description: text.slice(0, 200),
        storageKey,
        mimeType: "text/markdown",
        sizeBytes: Buffer.byteLength(text, "utf-8"),
        parsedMeta: parsedMeta as Prisma.InputJsonValue,
      },
    });
    const chunkCount = await indexArtifactChunks({ artifactId, tenantId, content: text });
    await prisma.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } }, data: { vectorized: true, chunkCount } });
  } else {
    await createArtifact({
      id: artifactId,
      tenantId,
      name: originalName,
      artifactType: "doc",
      mimeType: "text/markdown",
      content: text,
      visibility: visibility as "private" | "project" | "org",
      scope: { scopeType: scopeType as "individual" | "org", scopeId },
      storedBy: userId,
    });
    if (job.data.folderId || job.data.path) {
      await prisma.artifact.update({
        where: { tenantId_id: { tenantId, id: artifactId } },
        data: {
          ...(job.data.folderId ? { folderId: job.data.folderId } : {}),
          ...(job.data.path ? { path: job.data.path } : {})
        }
      });
    }
  }

  if (job.data.runLlmExtraction) {
    try {
      const extracted = await extractFromText(text, "markdown");
      const scope = { scopeType: scopeType as "individual" | "org", scopeId };

      for (const fact of extracted.facts) {
        const id = `doc_fact_${createHash("sha256").update(`${tenantId}:${artifactId}:${fact.key}`).digest("hex").slice(0, 16)}`;
        await upsertFact({
          id, tenantId, key: fact.key, valueJson: { value: fact.value },
          confidence: fact.confidence, category: fact.category,
          sourceRef: `artifact://${artifactId}`, storedBy: userId, scope,
        });
      }

      for (const dec of extracted.decisions) {
        const id = `doc_dec_${createHash("sha256").update(`${tenantId}:${artifactId}:${dec.title}`).digest("hex").slice(0, 16)}`;
        await upsertDecision({
          id, tenantId, title: dec.title, rationale: dec.rationale,
          status: "open", sourceRef: `artifact://${artifactId}`, storedBy: userId, scope,
        });
      }

      for (const task of extracted.tasks) {
        const id = `doc_task_${createHash("sha256").update(`${tenantId}:${artifactId}:${task.title}`).digest("hex").slice(0, 16)}`;
        await upsertTask({
          id, tenantId, title: task.title, status: "open",
          sourceRef: `artifact://${artifactId}`, storedBy: userId, scope,
        });
      }
    } catch (err) {
      console.error(`[upload-worker] LLM extraction failed for ${uploadId}:`, err);
    }
  }

  await prisma.documentUpload.update({
    where: { id: uploadId },
    data: { status: "done", artifactId },
  });
}

export function startUploadWorker(connection: Redis): Worker<UploadJobData> {
  const worker = new Worker<UploadJobData>(UPLOAD_QUEUE_NAME, processUploadJob, {
    connection,
    concurrency: 3,
  });

  worker.on("failed", async (job, err) => {
    if (!job) return;
    console.error(`[upload-worker] job ${job.id} failed:`, err.message);
    try {
      await prisma.documentUpload.update({
        where: { id: job.data.uploadId },
        data: { status: "failed", errorMessage: err.message.slice(0, 500) },
      });
    } catch {
      // Best effort — DB update in failure handler should not throw
    }
  });

  return worker;
}
