import { formatContinuityError } from "./core/errors.js";
import { continuityNow } from "./clock.js";
import { prisma } from "@one-brain/db";
import { randomUUID } from "node:crypto";

export async function queueArtifactStorageCleanup(tenantId: string, storageKey: string): Promise<void> {
  await prisma.continuityOutbox.upsert({ where: { tenantId_queueName_jobKey: {
    tenantId, queueName: "storage-cleanup", jobKey: storageKey } },
    create: { id: randomUUID(), tenantId, queueName: "storage-cleanup", jobKey: storageKey,
      payloadJson: { storageKey }, status: "pending",
      availableAt: new Date(continuityNow().getTime() + 5 * 60_000) },
    update: { status: "pending", sentAt: null, attempts: 0, lastError: null,
      availableAt: new Date(continuityNow().getTime() + 5 * 60_000) } });
}

export async function releaseArtifactStorageCleanup(tenantId: string, storageKey: string): Promise<void> {
  await prisma.continuityOutbox.updateMany({ where: { tenantId,
    queueName: "storage-cleanup", jobKey: storageKey, status: "pending" },
    data: { availableAt: continuityNow() } });
}

export async function dispatchArtifactOutbox(input: {
  enqueueIndex: (tenantId: string, artifactId: string, storageKey?: string) => Promise<void>;
  deleteObject: (storageKey: string) => Promise<void>;
  tenantId?: string;
  maxJobs?: number;
}): Promise<void> {
  const maxAttempts = 5;
  await prisma.continuityOutbox.updateMany({ where: {
    queueName: { in: ["artifact-index", "storage-cleanup"] },
    status: { in: ["pending", "dispatching"] }, attempts: { gte: maxAttempts },
    ...(input.tenantId ? { tenantId: input.tenantId } : {}) },
  data: { status: "dead" } });
  const rows = await prisma.continuityOutbox.findMany({ where: {
    queueName: { in: ["artifact-index", "storage-cleanup"] },
    status: { in: ["pending", "dispatching"] },
    attempts: { lt: maxAttempts }, availableAt: { lte: continuityNow() },
    ...(input.tenantId ? { tenantId: input.tenantId } : {}) },
    orderBy: { createdAt: "asc" }, take: input.maxJobs ?? 25 });
  for (const row of rows) {
    const claimed = await prisma.continuityOutbox.updateMany({ where: { id: row.id,
      status: row.status, attempts: row.attempts,
      availableAt: { lte: continuityNow() } },
    data: { status: "dispatching", attempts: { increment: 1 },
      availableAt: new Date(continuityNow().getTime() + 5 * 60_000) } });
    if (claimed.count !== 1) continue;
    try {
      if (row.queueName === "artifact-index") {
        const payload = row.payloadJson && typeof row.payloadJson === "object"
          && !Array.isArray(row.payloadJson) ? row.payloadJson : {};
        const artifactId = typeof payload.artifactId === "string" ? payload.artifactId : row.jobKey;
        const storageKey = typeof payload.storageKey === "string" ? payload.storageKey : undefined;
        const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: {
          tenantId: row.tenantId, id: artifactId } } });
        if (artifact && artifact.mimeType.startsWith("text/")
          && (!storageKey || artifact.storageKey === storageKey)) {
          await input.enqueueIndex(row.tenantId, artifactId, storageKey);
        }
      } else {
        const referenced = await prisma.artifact.findFirst({ where: {
          tenantId: row.tenantId, storageKey: row.jobKey }, select: { id: true } });
        if (!referenced) await input.deleteObject(row.jobKey);
      }
      await prisma.continuityOutbox.updateMany({ where: { id: row.id, status: "dispatching" },
        data: { status: "sent", sentAt: continuityNow(), lastError: null } });
    } catch (error) {
      await prisma.continuityOutbox.updateMany({ where: { id: row.id, status: "dispatching" },
        data: { status: row.attempts + 1 >= maxAttempts ? "dead" : "pending",
          lastError: formatContinuityError(error),
          availableAt: new Date(continuityNow().getTime() + 30_000) } });
    }
  }
}
