import { ContinuityWriteError } from "./errors.js";
import type { CommitResult } from "../facts.js";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";

export async function writeOperationReceipt(tx: Prisma.TransactionClient,
  data: Prisma.ContinuityOperationCreateArgs["data"]): Promise<void> {
  try {
    await tx.continuityOperation.create({ data });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another write");
    }
    throw error;
  }
}

export function readCommitReceipt(value: unknown): CommitResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The stored operation result is invalid");
  }
  const result = value as Record<string, unknown>;
  if (typeof result.id !== "string" || result.id.length === 0
    || typeof result.revision !== "number" || !Number.isSafeInteger(result.revision)
    || result.revision < 0 || typeof result.changed !== "boolean"
    || typeof result.alreadyApplied !== "boolean") {
    throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The stored operation result is invalid");
  }
  return { id: result.id, revision: result.revision,
    changed: result.changed, alreadyApplied: result.alreadyApplied };
}

export function replayCommitReceipt(receipt: { payloadHash: string; resultJson: unknown },
  payloadHash: string, conflictMessage: string): CommitResult {
  if (receipt.payloadHash !== payloadHash) {
    throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", conflictMessage);
  }
  return { ...readCommitReceipt(receipt.resultJson), alreadyApplied: true };
}

export async function copyTaskOperationReceipts(tenantId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const legacy = await tx.taskOperation.findMany({ where: { tenantId } });
    if (legacy.length === 0) return 0;
    const existing = await tx.continuityOperation.findMany({
      where: { tenantId, operationKey: { in: legacy.map((row) => row.operationKey) } }
    });
    const byKey = new Map(existing.map((row) => [row.operationKey, row]));
    const tasks = await tx.task.findMany({ where: { tenantId, id: { in: legacy.map((row) => row.taskId) } },
      select: { id: true, revision: true } });
    const revisionById = new Map(tasks.map((row) => [row.id, row.revision]));
    for (const row of legacy) {
      const present = byKey.get(row.operationKey);
      if (present && (present.targetType !== "task" || present.targetId !== row.taskId
        || present.payloadHash !== row.payloadHash)) {
        throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "A legacy task key conflicts with a continuity receipt");
      }
    }
    const missing = legacy.filter((row) => !byKey.has(row.operationKey));
    await tx.continuityOperation.createMany({ data: missing.map((row) => ({
      tenantId, operationKey: row.operationKey, principalType: "user", principalId: row.actorId,
      action: "task.upsert", targetType: "task", targetId: row.taskId,
      payloadHash: row.payloadHash,
      resultJson: { id: row.taskId, revision: revisionById.get(row.taskId) ?? 0,
        changed: false, alreadyApplied: false }
    })) });
    return missing.length;
  }, { timeout: 30_000, maxWait: 10_000 });
}
