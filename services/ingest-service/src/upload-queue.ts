import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { commitExtractedClaims, commitUploadedArtifactDocument, formatContinuityError,
  prepareArtifactCreate, prepareArtifactUpdate, prepareExtractedClaims,
  queueArtifactStorageCleanup, releaseArtifactStorageCleanup,
  type ExtractedClaimInput } from "@one-brain/continuity-writes";
import { getObjectBuffer, putObject } from "@one-brain/storage";
import { extractText, isSupportedMimeType } from "./text-extractor.js";
import { parseSkillFrontmatter } from "./artifact.js";
import { extractFromText, type ExtractedItemSets } from "./ingest.js";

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

function uploadClaimInputs(input: {
  tenantId: string; userId: string; artifactId: string;
  scope: { scopeType: "individual" | "org"; scopeId: string };
  extracted: ExtractedItemSets;
}): ExtractedClaimInput[] {
  const { tenantId, userId, artifactId, scope, extracted } = input;
  const sourceRef = `artifact://${artifactId}`;
  const claims: ExtractedClaimInput[] = [];
  for (const fact of extracted.facts) {
    const id = `doc_fact_${createHash("sha256").update(`${tenantId}:${artifactId}:${fact.key}`).digest("hex").slice(0, 16)}`;
    claims.push({ kind: "fact", value: { id, tenantId, key: fact.key,
      valueJson: { value: fact.value }, confidence: fact.confidence, category: fact.category,
      sourceRef, storedBy: userId, scope } });
  }
  for (const dec of extracted.decisions) {
    const id = `doc_dec_${createHash("sha256").update(`${tenantId}:${artifactId}:${dec.title}`).digest("hex").slice(0, 16)}`;
    claims.push({ kind: "decision", value: { id, tenantId, title: dec.title,
      rationale: dec.rationale, status: "open", sourceRef, storedBy: userId, scope } });
  }
  for (const task of extracted.tasks) {
    const id = `doc_task_${createHash("sha256").update(`${tenantId}:${artifactId}:${task.title}`).digest("hex").slice(0, 16)}`;
    claims.push({ kind: "task", value: { id, tenantId, title: task.title,
      status: "open", sourceRef, storedBy: userId, scope } });
  }
  for (const convention of extracted.conventions) {
    const id = `doc_conv_${createHash("sha256").update(`${tenantId}:${artifactId}:${convention.key}`).digest("hex").slice(0, 16)}`;
    claims.push({ kind: "convention", value: { id, tenantId, scope,
      key: convention.key, value: convention.value, source: sourceRef, category: "ingested" } });
  }
  return claims;
}

export async function writeUploadExtractedClaims(input: {
  tenantId: string; userId: string; artifactId: string;
  scope: { scopeType: "individual" | "org"; scopeId: string };
  extracted: ExtractedItemSets;
}): Promise<void> {
  const prepared = await prepareExtractedClaims(uploadClaimInputs(input),
    { kind: "user", userId: input.userId }, { tenantId: input.tenantId, scope: input.scope });
  await commitExtractedClaims(prepared);
}

export async function processUploadJob(job: Job<UploadJobData>): Promise<void> {
  const { uploadId, tenantId, userId, storageKey, mimeType, originalName } = job.data;
  const expectedArtifactId = job.data.replaceArtifactId ?? `art_${uploadId}`;
  const upload = await prisma.documentUpload.findUniqueOrThrow({ where: { id: uploadId } });
  if (upload.tenantId !== tenantId || upload.userId !== userId || upload.storageKey !== storageKey) {
    throw new Error("UPLOAD_JOB_MISMATCH: Upload job does not match its database row");
  }
  if (upload.status === "done" && upload.artifactId === expectedArtifactId) return;
  if (upload.status === "done") throw new Error("UPLOAD_JOB_MISMATCH: Upload already completed with another artifact");
  await prisma.documentUpload.updateMany({ where: { id: uploadId, status: { not: "done" } },
    data: { status: "processing" } });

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
  const artifactId = expectedArtifactId;
  const existingArtifact = isReplace
    ? await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: artifactId } } })
    : null;
  const scopeType = (existingArtifact?.scopeType ?? job.data.scopeType ?? "individual") as "individual" | "org";
  const scope = { scopeType,
    scopeId: existingArtifact?.scopeId ?? job.data.scopeId ?? (scopeType === "org" ? tenantId : userId) };
  if (job.data.visibility && !["private", "project", "org"].includes(job.data.visibility)) {
    throw new Error("INVALID_VISIBILITY: Unsupported artifact visibility");
  }
  const visibility = job.data.visibility as "private" | "project" | "org" | undefined;
  const principal = { kind: "user" as const, userId };
  const extracted = job.data.runLlmExtraction ? await extractFromText(text, "markdown") : null;
  const prepared = extracted ? await prepareExtractedClaims(uploadClaimInputs({
    tenantId, userId, artifactId, scope, extracted
  }), principal, { tenantId, scope }) : null;
  const objectKey = `${tenantId}/artifacts/${artifactId}/revisions/${randomUUID()}`;
  const contentHash = createHash("sha256").update(text).digest("hex");
  const operationKey = `upload:${uploadId}`;
  const artifact = existingArtifact
    ? { kind: "update" as const, prepared: await prepareArtifactUpdate({
      tenantId, artifactId, principal, operationKey,
      expectedUpdatedAt: existingArtifact.updatedAt.toISOString(),
      expectedStorageKey: existingArtifact.storageKey,
      name: originalName, description: text.slice(0, 200), storageKey: objectKey,
      mimeType: "text/markdown", sizeBytes: Buffer.byteLength(text, "utf-8"),
      contentHash, parsedMeta: parseSkillFrontmatter(text), inlineIndex: false
    }) }
    : { kind: "create" as const, prepared: await prepareArtifactCreate({
      tenantId, artifactId, principal, operationKey,
      name: originalName, description: text.slice(0, 200), artifactType: "doc",
      mimeType: "text/markdown", storageKey: objectKey,
      contentHash, sizeBytes: Buffer.byteLength(text, "utf-8"),
      visibility: visibility ?? (scopeType === "org" ? "org" : "private"),
      scope, storedBy: userId, folderId: job.data.folderId ?? null,
      path: job.data.path ?? null, parsedMeta: {}, shouldIndex: true
    }) };
  await queueArtifactStorageCleanup(tenantId, objectKey);
  try {
    await putObject(objectKey, text, "text/markdown");
    const committed = await commitUploadedArtifactDocument({ tenantId, userId, uploadId,
      sourceStorageKey: storageKey, artifact, chunks: [], claims: prepared ?? undefined });
    if (!committed) {
      await releaseArtifactStorageCleanup(tenantId, objectKey);
      return;
    }
  } catch (error) {
    await releaseArtifactStorageCleanup(tenantId, objectKey);
    throw error;
  }
  console.log(`[upload-worker] processed ${uploadId} -> ${artifactId} (${JSON.stringify(originalName)})`);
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
      await recordUploadFailure(job.data.uploadId, err);
    } catch (cleanupError) {
      console.warn(`[upload-worker] could not record failure for ${job.id}:`, cleanupError);
    }
  });

  return worker;
}

export async function recordUploadFailure(uploadId: string, error: unknown): Promise<void> {
  await prisma.documentUpload.updateMany({ where: { id: uploadId, status: { not: "done" } },
    data: { status: "failed", errorMessage: formatContinuityError(error).slice(0, 500) } });
}
