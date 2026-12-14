import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { withRetry } from "./core/retry.js";
import { tagContinuityTransaction } from "./core/statement-tag.js";

export type RetiredConnectorFactBackfillProgress = { scanned: number; updated: number };

export async function backfillRetiredConnectorFacts(options: {
  tenantId?: string; batchSize?: number;
  onBatch?: (progress: RetiredConnectorFactBackfillProgress) => void;
} = {}): Promise<RetiredConnectorFactBackfillProgress> {
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new Error("batchSize must be between 1 and 200");
  }
  const progress = { scanned: 0, updated: 0 };
  let cursor: { tenantId: string; id: string } | undefined;
  for (;;) {
    const rows = await prisma.fact.findMany({ where: {
      ...(options.tenantId ? { tenantId: options.tenantId } : {}),
      staleAt: { not: null }, archivedAt: null,
      storedBy: { startsWith: "connection:" },
      ...(cursor ? { OR: [{ tenantId: { gt: cursor.tenantId } },
        { tenantId: cursor.tenantId, id: { gt: cursor.id } }] } : {})
    }, orderBy: [{ tenantId: "asc" }, { id: "asc" }], take: batchSize,
    select: { tenantId: true, id: true, staleAt: true, updatedAt: true } });
    if (rows.length === 0) break;
    cursor = { tenantId: rows[rows.length - 1]!.tenantId, id: rows[rows.length - 1]!.id };
    const updated = await withRetry(() => prisma.$transaction(async (tx) => {
      await tagContinuityTransaction(tx);
      let count = 0;
      for (const row of rows) {
        const changed = await tx.fact.updateMany({ where: { tenantId: row.tenantId, id: row.id,
          staleAt: row.staleAt, archivedAt: null, updatedAt: row.updatedAt,
          storedBy: { startsWith: "connection:" } },
        data: { archivedAt: row.staleAt, updatedAt: row.updatedAt } });
        count += changed.count;
      }
      return count;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000, timeout: 60_000 }), "The retired connector fact backfill could not commit");
    progress.scanned += rows.length;
    progress.updated += updated;
    options.onBatch?.({ ...progress });
  }
  return progress;
}
