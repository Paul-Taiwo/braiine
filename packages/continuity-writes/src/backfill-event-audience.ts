import { prisma, snapshotEventResourceAudience } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { withRetry } from "./core/retry.js";
import { tagContinuityTransaction } from "./core/statement-tag.js";

export type EventAudienceBackfillProgress = { scanned: number; updated: number };

export async function backfillEventAudience(options: {
  tenantId?: string; batchSize?: number;
  onBatch?: (progress: EventAudienceBackfillProgress) => void;
} = {}): Promise<EventAudienceBackfillProgress> {
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new Error("batchSize must be between 1 and 200");
  }
  const progress = { scanned: 0, updated: 0 };
  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.eventLog.findMany({ where: {
      ...(options.tenantId ? { tenantId: options.tenantId } : {}),
      resourceType: { in: ["artifact", "folder"] }, resourceId: { not: null },
      provenanceJson: { path: ["resourceAudience"], equals: Prisma.DbNull },
      ...(cursor ? { id: { gt: cursor } } : {})
    }, orderBy: { id: "asc" }, take: batchSize, select: { id: true } });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    const updated = await withRetry(() => prisma.$transaction(async (tx) => {
      await tagContinuityTransaction(tx);
      let count = 0;
      for (const candidate of rows) {
        const event = await tx.eventLog.findUnique({ where: { id: candidate.id }, select: {
          id: true, tenantId: true, resourceType: true, resourceId: true,
          scopeType: true, scopeId: true, actorId: true, provenanceJson: true
        } });
        if (!event || (event.resourceType !== "artifact" && event.resourceType !== "folder")
          || !event.resourceId) continue;
        const provenance = event.provenanceJson;
        const existing = provenance && typeof provenance === "object" && !Array.isArray(provenance)
          ? provenance as Record<string, unknown> : {};
        if (Object.hasOwn(existing, "resourceAudience")) continue;
        const resourceExists = event.resourceType === "artifact"
          ? await tx.artifact.findUnique({ where: { tenantId_id: {
            tenantId: event.tenantId, id: event.resourceId } }, select: { id: true } })
          : await tx.knowledgeFolder.findFirst({ where: {
            tenantId: event.tenantId, id: event.resourceId }, select: { id: true } });
        if (!resourceExists) continue;
        const audience = await snapshotEventResourceAudience(tx, {
          tenantId: event.tenantId, resourceType: event.resourceType, resourceId: event.resourceId,
          scopeType: event.scopeType, scopeId: event.scopeId, actorId: event.actorId
        });
        const changed = await tx.eventLog.updateMany({ where: {
          id: event.id, resourceType: event.resourceType, resourceId: event.resourceId,
          provenanceJson: { path: ["resourceAudience"], equals: Prisma.DbNull }
        }, data: { provenanceJson: { ...existing, resourceAudience: audience } as Prisma.InputJsonValue } });
        count += changed.count;
      }
      return count;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000, timeout: 60_000 }), "The event audience backfill could not commit");
    progress.scanned += rows.length;
    progress.updated += updated;
    options.onBatch?.({ ...progress });
  }
  return progress;
}
