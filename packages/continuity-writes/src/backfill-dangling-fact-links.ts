import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { continuityNow } from "./clock.js";
import { bumpScope, recordAudit } from "./core/audit.js";
import { hash } from "./core/hash.js";
import { lockKeys } from "./core/locks.js";
import { scopeOf } from "./core/principals.js";
import { withRetry } from "./core/retry.js";
import { setHistoryRevision } from "./facts.js";

export type DanglingFactLinkBackfillProgress = { scanned: number; updated: number };

export async function backfillDanglingFactLinks(options: {
  tenantId?: string; batchSize?: number;
  onBatch?: (progress: DanglingFactLinkBackfillProgress) => void;
} = {}): Promise<DanglingFactLinkBackfillProgress> {
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new Error("batchSize must be between 1 and 200");
  }
  const progress = { scanned: 0, updated: 0 };
  let cursor: { tenantId: string; id: string } | undefined;
  for (;;) {
    const rows = await prisma.fact.findMany({ where: {
      ...(options.tenantId ? { tenantId: options.tenantId } : {}),
      AND: [
        { OR: [{ supersedesFactId: { not: null } }, { linkedFactId: { not: null } }] },
        ...(cursor ? [{ OR: [{ tenantId: { gt: cursor.tenantId } },
          { tenantId: cursor.tenantId, id: { gt: cursor.id } }] }] : [])
      ]
    }, orderBy: [{ tenantId: "asc" }, { id: "asc" }], take: batchSize,
    select: { tenantId: true, id: true, revision: true,
      supersedesFactId: true, linkedFactId: true } });
    if (rows.length === 0) break;
    cursor = { tenantId: rows[rows.length - 1]!.tenantId, id: rows[rows.length - 1]!.id };
    const operationKey = `backfill:dangling-fact-links:${hash(rows)}`;
    const updated = await withRetry(() => prisma.$transaction(async (tx) => {
      const byTenant = new Map<string, Set<string>>();
      for (const row of rows) {
        const ids = byTenant.get(row.tenantId) ?? new Set<string>();
        ids.add(row.id);
        if (row.supersedesFactId) ids.add(row.supersedesFactId);
        if (row.linkedFactId) ids.add(row.linkedFactId);
        byTenant.set(row.tenantId, ids);
      }
      for (const [tenantId, ids] of [...byTenant.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        await lockKeys(tx, tenantId, [...ids].map((id) => `id:${id}`));
      }
      const anchors = new Map<string, { tenantId: string; scope: ReturnType<typeof scopeOf>;
        eventId: string; recordId: string }>();
      let count = 0;
      for (const candidate of rows) {
        const row = await tx.fact.findUnique({ where: { tenantId_id: {
          tenantId: candidate.tenantId, id: candidate.id } } });
        if (!row || (row.supersedesFactId !== candidate.supersedesFactId
          || row.linkedFactId !== candidate.linkedFactId)) continue;
        const targets = [...new Set([row.supersedesFactId, row.linkedFactId]
          .filter((id): id is string => Boolean(id)))];
        const existing = await tx.fact.findMany({ where: { tenantId: row.tenantId,
          id: { in: targets } }, select: { id: true } });
        const live = new Set(existing.map((target) => target.id));
        const clearSupersedes = row.supersedesFactId !== null && !live.has(row.supersedesFactId);
        const clearLinked = row.linkedFactId !== null && !live.has(row.linkedFactId);
        if (!clearSupersedes && !clearLinked) continue;
        const saved = await tx.fact.update({ where: { tenantId_id: {
          tenantId: row.tenantId, id: row.id } }, data: {
            supersedesFactId: clearSupersedes ? null : row.supersedesFactId,
            linkedFactId: clearLinked ? null : row.linkedFactId,
            linkKind: clearLinked ? null : row.linkKind,
            revision: { increment: 1 }, updatedAt: continuityNow()
          } });
        await setHistoryRevision(tx, row.tenantId, row.id, saved.revision);
        const scope = scopeOf(row);
        const eventType = "knowledge.fact_links_cleared";
        const actorId = "system:backfill:dangling-fact-links";
        const eventId = await recordAudit(tx, { tenantId: row.tenantId, operationKey,
          recordType: "fact", recordId: row.id, scope, eventType, actorId,
          payload: { id: row.id, key: row.key,
            supersedesFactId: saved.supersedesFactId, linkedFactId: saved.linkedFactId } });
        const anchorKey = `${row.tenantId}:${scope.scopeType}:${scope.scopeId}`;
        if (!anchors.has(anchorKey)) {
          anchors.set(anchorKey, { tenantId: row.tenantId, scope, eventId, recordId: row.id });
        }
        count += 1;
      }
      for (const anchor of [...anchors.values()].sort((a, b) =>
        `${a.tenantId}:${a.scope.scopeType}:${a.scope.scopeId}`.localeCompare(
          `${b.tenantId}:${b.scope.scopeType}:${b.scope.scopeId}`))) {
        await bumpScope(tx, { ...anchor, operationKey,
          eventType: "knowledge.fact_links_cleared",
          actorId: "system:backfill:dangling-fact-links", recordType: "fact" });
      }
      return count;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000, timeout: 60_000 }), "The dangling fact link backfill could not commit");
    progress.scanned += rows.length;
    progress.updated += updated;
    options.onBatch?.({ ...progress });
  }
  return progress;
}
