import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { continuityNow } from "./clock.js";
import { bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { lockKeys } from "./core/locks.js";
import { Principal, actorId, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";

export function possibleDuplicateId(tenantId: string, leftId: string, rightId: string): string {
  const [first, second] = [leftId, rightId].sort();
  return `fact_dup_${hash([tenantId, first, second])}`;
}

export async function closeOpenPossibleDuplicates(tx: Prisma.TransactionClient, input: {
  tenantId: string; factIds: string[]; status: "closed" | "superseded";
  actorId: string; operationKey: string;
}): Promise<string[]> {
  if (input.factIds.length === 0) return [];
  await tx.$queryRaw`
    SELECT id FROM fact_possible_duplicates
    WHERE tenant_id = ${input.tenantId} AND status = 'open'
      AND (fact_id = ANY(${input.factIds}::text[])
        OR candidate_fact_id = ANY(${input.factIds}::text[]))
    ORDER BY id FOR UPDATE
  `;
  const pairs = await tx.factPossibleDuplicate.findMany({ where: { tenantId: input.tenantId,
    status: "open", OR: [{ factId: { in: input.factIds } },
      { candidateFactId: { in: input.factIds } }] },
    select: { id: true, factId: true, candidateFactId: true,
      scopeType: true, scopeId: true, projectId: true } });
  if (pairs.length === 0) return [];
  await tx.factPossibleDuplicate.updateMany({ where: { id: { in: pairs.map((pair) => pair.id) },
    status: "open" }, data: { status: input.status,
    resolvedAt: continuityNow(), resolvedBy: input.actorId } });
  for (const pair of pairs) {
    await recordAudit(tx, { tenantId: input.tenantId, operationKey: input.operationKey,
      recordType: "fact_duplicate", recordId: pair.id, scope: scopeOf(pair),
      eventType: `knowledge.fact_possible_duplicate_${input.status}`,
      actorId: input.actorId, sourceRef: `fact://${pair.factId}`,
      payload: { pairId: pair.id,
        factId: pair.factId, candidateFactId: pair.candidateFactId } });
  }
  return pairs.map((pair) => pair.id);
}

export async function flagPossibleDuplicate(tx: Prisma.TransactionClient, input: {
  tenantId: string; source: { id: string; revision: number; scopeType: string; scopeId: string;
    projectId: string | null; storedBy: string | null };
  candidate: { id: string; revision: number; scopeType: string; scopeId: string;
    projectId: string | null }; similarity: number; operationKey: string;
}): Promise<string | null> {
  const [first, second] = [input.source, input.candidate].sort((left, right) => left.id.localeCompare(right.id));
  const id = possibleDuplicateId(input.tenantId, first.id, second.id);
  const previous = await tx.factPossibleDuplicate.findUnique({ where: { id } });
  if (previous && previous.factRevision === first.revision
    && previous.candidateRevision === second.revision) return null;
  const scope = scopeOf(input.source);
  if (!equalScope(scope, scopeOf(input.candidate))) return null;
  const now = continuityNow();
  const values = { factRevision: first.revision, candidateRevision: second.revision,
    similarity: input.similarity, scopeType: scope.scopeType, scopeId: scope.scopeId,
    projectId: scope.projectId ?? null, status: "open", detectedAt: now,
    resolvedAt: null, resolvedBy: null };
  if (previous) {
    await tx.factPossibleDuplicate.update({ where: { id }, data: values });
  } else {
    await tx.factPossibleDuplicate.create({ data: { id, tenantId: input.tenantId,
      factId: first.id, candidateFactId: second.id, ...values } });
  }
  const actor = input.source.storedBy ?? "continuity-writes";
  const eventType = "knowledge.fact_possible_duplicate_detected";
  const eventId = await recordAudit(tx, { tenantId: input.tenantId, operationKey: input.operationKey,
    recordType: "fact_duplicate", recordId: id, scope, eventType, actorId: actor,
    sourceRef: `fact://${first.id}`,
    payload: { pairId: id, factId: first.id, candidateFactId: second.id,
      similarity: input.similarity } });
  return eventId;
}

export async function dismissPossibleDuplicate(input: {
  tenantId: string; pairId: string; operationKey: string; principal: Principal;
}): Promise<{ id: string; revision: number; changed: boolean; alreadyApplied: boolean }> {
  if (!input.tenantId || !input.pairId || !input.operationKey || input.operationKey.length > 255
    || input.principal.kind === "connection") {
    throw new ContinuityWriteError("INVALID_OPERATION", "A user, pair and operation key are required");
  }
  const actor = actorId(input.principal);
  const payloadHash = hash([input.tenantId, input.pairId, actor, "dismiss"]);
  return withRetry(() => prisma.$transaction(async (tx) => {
    const pair = await tx.factPossibleDuplicate.findFirst({ where: {
      id: input.pairId, tenantId: input.tenantId } });
    if (!pair) throw new ContinuityWriteError("VERSION_CONFLICT", "The possible duplicate is unavailable");
    const scope = scopeOf(pair);
    try {
      await authorizeScope(tx, input.principal, input.tenantId, scope, null);
    } catch (error) {
      if (!(error instanceof ContinuityWriteError)) throw error;
      throw new ContinuityWriteError("VERSION_CONFLICT", "The possible duplicate is unavailable");
    }
    const denied = await tx.aclRule.findFirst({ where: { tenantId: input.tenantId,
      effect: "deny", resourceType: { in: ["fact", "*"] },
      resourceId: { in: [pair.factId, pair.candidateFactId, "*"] },
      subjectType: { in: ["principal", "*"] }, subjectId: { in: [actor, "*"] } },
    select: { id: true } });
    if (denied) throw new ContinuityWriteError("VERSION_CONFLICT",
      "The possible duplicate is unavailable");
    await lockKeys(tx, input.tenantId, [`operation:${input.operationKey}`,
      `id:${pair.factId}`, `id:${pair.candidateFactId}`]);
    const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId: input.tenantId, operationKey: input.operationKey } } });
    if (receipt) return replayCommitReceipt(receipt, payloadHash, "The dismiss operation key belongs to another request");
    await tx.$queryRaw`SELECT id FROM fact_possible_duplicates WHERE id = ${pair.id} FOR UPDATE`;
    const current = await tx.factPossibleDuplicate.findUniqueOrThrow({ where: { id: pair.id } });
    const changed = current.status === "open";
    if (changed) {
      await tx.factPossibleDuplicate.update({ where: { id: pair.id }, data: {
        status: "dismissed", resolvedAt: continuityNow(), resolvedBy: actor } });
      const eventType = "knowledge.fact_possible_duplicate_dismissed";
      const eventId = await recordAudit(tx, { tenantId: input.tenantId,
        operationKey: input.operationKey, recordType: "fact", recordId: pair.factId,
        scope, eventType, actorId: actor, payload: { pairId: pair.id,
          factId: pair.factId, candidateFactId: pair.candidateFactId } });
      await bumpScope(tx, { tenantId: input.tenantId, operationKey: input.operationKey,
        scope, eventId, eventType, actorId: actor, recordType: "fact", recordId: pair.factId });
    }
    const result = { id: pair.id, revision: 0, changed, alreadyApplied: false };
    await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId: input.tenantId,
      operationKey: input.operationKey, principalType: input.principal.kind,
      principalId: actor, action: "fact_duplicate.dismiss", targetType: "fact_duplicate",
      targetId: pair.id, payloadHash, resultJson: result });
    return result;
  }, { timeout: 30_000, maxWait: 10_000 }), "The possible duplicate could not be dismissed");
}
