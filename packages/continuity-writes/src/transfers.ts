import { conventionHash, nextConventionCommitOrder } from "./conventions.js";
import { ScopeBumpInput, bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { lockPreparedKeys } from "./core/locks.js";
import { Principal, Scope, actorId, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { CommitResult, nextRevision, rowHash, setHistoryRevision } from "./facts.js";
import { setRecordDeleteCapturedAt } from "./records.js";
import { continuityNow } from "./clock.js";
import { queueVectorIndex } from "./vector-outbox.js";
import { closeOpenPossibleDuplicates } from "./possible-duplicates.js";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";

export type TransferOperation = {
  kind: "fact" | "convention";
  fromTenantId: string;
  toTenantId: string;
  recordId: string;
  toScope: Scope;
  expectedRevision?: number;
  operationKey: string;
  principal: Principal;
};

export type PreparedTransfer = {
  operation: TransferOperation;
  fromScope: Scope;
  observedHash: string | null;
  payloadHash: string;
  observedKey: string | null;
  observedSource: string | null;
};

export type TransferReceipt = CommitResult & {
  fromTenantId: string; toTenantId: string; fromScope: Scope;
};

export function readTransferReceipt(value: Prisma.JsonValue): TransferReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || typeof value.id !== "string" || typeof value.revision !== "number"
    || typeof value.changed !== "boolean" || typeof value.fromTenantId !== "string"
    || typeof value.toTenantId !== "string" || !value.fromScope
    || typeof value.fromScope !== "object" || Array.isArray(value.fromScope)
    || typeof value.fromScope.scopeType !== "string"
    || typeof value.fromScope.scopeId !== "string") {
    throw new ContinuityWriteError("INVALID_RECEIPT", "The transfer receipt is invalid");
  }
  return { id: value.id, revision: value.revision, changed: value.changed,
    alreadyApplied: true, fromTenantId: value.fromTenantId, toTenantId: value.toTenantId,
    fromScope: { scopeType: value.fromScope.scopeType as Scope["scopeType"],
      scopeId: value.fromScope.scopeId,
      projectId: typeof value.fromScope.projectId === "string" ? value.fromScope.projectId : null } };
}

export async function prepareTransfer(operation: TransferOperation): Promise<PreparedTransfer> {
  if (!operation.recordId || !operation.fromTenantId || !operation.toTenantId
    || !operation.operationKey || operation.operationKey.length > 255
    || operation.principal.kind === "connection"
    || !["org", "individual"].includes(operation.toScope.scopeType)
    || !operation.toScope.scopeId
    || (operation.toScope.scopeType === "org" && operation.toScope.scopeId !== operation.toTenantId)
    || (operation.kind === "fact" && (!Number.isInteger(operation.expectedRevision)
      || operation.expectedRevision! < 0))) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A valid transfer target, revision and operation key are required");
  }
  if (operation.kind === "convention") operation = { ...operation, expectedRevision: undefined };
  const payloadHash = hash(operation);
  const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId: operation.fromTenantId, operationKey: operation.operationKey } } });
  if (receipt) {
    if (receipt.action !== `${operation.kind}.transfer` || receipt.targetId !== operation.recordId
      || receipt.payloadHash !== payloadHash) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The transfer operation key belongs to another request");
    }
    return { operation, fromScope: readTransferReceipt(receipt.resultJson).fromScope,
      observedHash: null, payloadHash, observedKey: null, observedSource: null };
  }
  if (operation.kind === "fact") {
    const row = await prisma.fact.findUnique({ where: { tenantId_id: {
      tenantId: operation.fromTenantId, id: operation.recordId } } });
    if (!row || row.revision !== operation.expectedRevision) {
      throw new ContinuityWriteError("VERSION_CONFLICT", "The fact revision is unavailable or stale");
    }
    return { operation, fromScope: scopeOf(row), observedHash: rowHash(row),
      payloadHash, observedKey: row.key, observedSource: row.sourceRef };
  }
  const row = await prisma.convention.findUnique({ where: { id: operation.recordId } });
  if (!row || row.tenantId !== operation.fromTenantId) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The convention is unavailable");
  }
  return { operation, fromScope: scopeOf(row), observedHash: conventionHash(row),
    payloadHash, observedKey: row.key, observedSource: row.source };
}

export async function commitTransferInTransaction(prepared: PreparedTransfer,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, fromScope } = prepared;
  const { kind, fromTenantId, toTenantId, recordId, toScope, operationKey, principal } = operation;
  for (const target of [
    { tenantId: fromTenantId, scope: fromScope },
    { tenantId: toTenantId, scope: toScope },
  ].sort((left, right) => `${left.tenantId}:${left.scope.scopeType}:${left.scope.scopeId}`.localeCompare(
    `${right.tenantId}:${right.scope.scopeType}:${right.scope.scopeId}`))) {
    await authorizeScope(tx, principal, target.tenantId, target.scope, null);
  }
  const locks: Array<{ namespace: "continuity"; tenantId: string; key: string }> = [];
  for (const tenantId of [...new Set([fromTenantId, toTenantId])].sort()) {
    const keys = [`operation:${operationKey}`,
      kind === "fact" ? `id:${recordId}` : `convention:id:${recordId}`];
    if (kind === "convention" && prepared.observedKey && prepared.observedSource) {
      keys.push(`convention:key:${fromScope.scopeType}:${fromScope.scopeId}:${prepared.observedKey}:${prepared.observedSource}`);
      keys.push(`convention:key:${toScope.scopeType}:${toScope.scopeId}:${prepared.observedKey}:${prepared.observedSource}`);
    }
    for (const key of keys) locks.push({ namespace: "continuity", tenantId, key });
  }
  await lockPreparedKeys(tx, locks);
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId: fromTenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== `${kind}.transfer` || receipt.targetId !== recordId
      || receipt.payloadHash !== prepared.payloadHash) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The transfer operation key belongs to another request");
    }
    const saved = readTransferReceipt(receipt.resultJson);
    return { id: saved.id, revision: saved.revision, changed: saved.changed, alreadyApplied: true };
  }
  if (toTenantId !== fromTenantId) {
    const destinationReceipt = await tx.continuityOperation.findUnique({ where: {
      tenantId_operationKey: { tenantId: toTenantId, operationKey } } });
    if (destinationReceipt) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The destination operation key belongs to another request");
    }
  }
  const actor = actorId(principal);
  let revision = 0;
  const changed = fromTenantId !== toTenantId || !equalScope(fromScope, toScope);
  if (kind === "fact") {
    const row = await tx.fact.findUnique({ where: { tenantId_id: {
      tenantId: fromTenantId, id: recordId } } });
    if (!row || rowHash(row) !== prepared.observedHash) {
      throw new ContinuityWriteError("STALE_PREPARE", "The fact changed after preparation");
    }
    if (row.revision !== operation.expectedRevision) {
      throw new ContinuityWriteError("VERSION_CONFLICT", "The fact revision is stale");
    }
    revision = row.revision;
    if (changed) {
      await closeOpenPossibleDuplicates(tx, { tenantId: fromTenantId, factIds: [recordId],
        status: "closed", actorId: actor, operationKey });
      const dependent = await tx.fact.findFirst({ where: { tenantId: fromTenantId,
        OR: [{ supersedesFactId: recordId }, { linkedFactId: recordId }] },
      select: { id: true } });
      if (row.supersedesFactId || row.linkedFactId || dependent) {
        throw new ContinuityWriteError("FACT_LINK_SCOPE_CONFLICT",
          "A linked fact cannot move to another scope");
      }
      if (fromTenantId !== toTenantId) {
        const destination = await tx.fact.findUnique({ where: { tenantId_id: {
          tenantId: toTenantId, id: recordId } }, select: { id: true } });
        const indexed = await tx.vectorRecord.findFirst({ where: {
          tenantId: toTenantId, sourceTable: "facts", sourceId: recordId }, select: { vectorId: true } });
        if (destination || indexed) {
          throw new ContinuityWriteError("VERSION_CONFLICT", "The destination already contains this fact id");
        }
        revision = Math.max(row.revision + 2, await nextRevision(tx, toTenantId, recordId));
        await tx.fact.delete({ where: { tenantId_id: { tenantId: fromTenantId, id: recordId } } });
        await setHistoryRevision(tx, fromTenantId, recordId, row.revision + 1);
        await tx.fact.create({ data: { ...row, tenantId: toTenantId,
          valueJson: row.valueJson as Prisma.InputJsonValue,
          scopeType: toScope.scopeType, scopeId: toScope.scopeId,
          projectId: toScope.projectId ?? null, storedBy: actor,
          revision, updatedAt: continuityNow() } });
        await setHistoryRevision(tx, toTenantId, recordId, revision);
      } else {
        revision = row.revision + 1;
        await tx.fact.update({ where: { tenantId_id: { tenantId: fromTenantId, id: recordId } },
          data: { scopeType: toScope.scopeType, scopeId: toScope.scopeId,
            projectId: toScope.projectId ?? null, storedBy: actor,
            revision, updatedAt: continuityNow() } });
        await setHistoryRevision(tx, fromTenantId, recordId, revision);
      }
      const metadata = JSON.stringify({ scopeType: toScope.scopeType, scopeId: toScope.scopeId,
        projectId: toScope.projectId ?? null });
      const vectorId = hash([toTenantId, "facts", recordId]);
      await tx.$executeRaw`
        UPDATE vector_records SET tenant_id = ${toTenantId}, vector_id = ${vectorId},
          metadata_json = metadata_json || ${metadata}::jsonb
        WHERE tenant_id = ${fromTenantId} AND source_table = 'facts' AND source_id = ${recordId}
      `;
      const superseded = await tx.eventLog.findFirst({ where: { tenantId: fromTenantId,
        eventType: "knowledge.fact_superseded", resourceType: "fact", resourceId: recordId },
      select: { id: true } });
      if (!row.archivedAt && !superseded) await queueVectorIndex(tx, { tenantId: toTenantId,
        kind: "fact", id: recordId, revision });
    }
  } else {
    const row = await tx.convention.findUnique({ where: { id: recordId } });
    if (!row || row.tenantId !== fromTenantId || conventionHash(row) !== prepared.observedHash) {
      throw new ContinuityWriteError("STALE_PREPARE", "The convention changed after preparation");
    }
    if (changed) {
      const source = row.source.startsWith("source://") ? `web-ui:detached:${recordId}` : row.source;
      const byKey = await tx.convention.findUnique({ where: { tenantId_scopeType_scopeId_key_source: {
        tenantId: toTenantId, scopeType: toScope.scopeType, scopeId: toScope.scopeId,
        key: row.key, source } }, select: { id: true } });
      if (byKey && byKey.id !== recordId) {
        throw new ContinuityWriteError("VERSION_CONFLICT", "The destination already has this convention");
      }
      if (fromTenantId !== toTenantId) {
        await tx.convention.delete({ where: { id: recordId } });
        await setRecordDeleteCapturedAt(tx, "convention", fromTenantId, recordId);
        await tx.convention.create({ data: { ...row, tenantId: toTenantId,
          scopeType: toScope.scopeType, scopeId: toScope.scopeId,
          projectId: toScope.projectId ?? null, source, updatedAt: continuityNow(),
          commitOrder: await nextConventionCommitOrder(tx, toTenantId) } });
      } else {
        await tx.convention.update({ where: { id: recordId }, data: {
          scopeType: toScope.scopeType, scopeId: toScope.scopeId,
          projectId: toScope.projectId ?? null, source, updatedAt: continuityNow(),
          commitOrder: await nextConventionCommitOrder(tx, toTenantId) } });
      }
      const latest = await tx.conventionRevision.findFirstOrThrow({ where: {
        tenantId: toTenantId, conventionId: recordId }, orderBy: { captureSeq: "desc" },
        select: { captureSeq: true } });
      await tx.conventionRevision.update({ where: { tenantId_conventionId_captureSeq: {
        tenantId: toTenantId, conventionId: recordId, captureSeq: latest.captureSeq } },
        data: { capturedAt: continuityNow() } });
    }
  }
  if (changed) {
    const scopes = new Map<string, { tenantId: string; scope: Scope }>();
    for (const affected of [
      { tenantId: fromTenantId, scope: fromScope },
      { tenantId: toTenantId, scope: toScope },
    ]) scopes.set(`${affected.tenantId}:${affected.scope.scopeType}:${affected.scope.scopeId}`, affected);
    const bumps: ScopeBumpInput[] = [];
    for (const affected of scopes.values()) {
      const eventType = `knowledge.${kind}_transferred`;
      const eventId = await recordAudit(tx, { tenantId: affected.tenantId, operationKey,
        recordType: kind, recordId, scope: affected.scope, eventType, actorId: actor,
        payload: { id: recordId, fromTenantId, fromScope, toTenantId, toScope } });
      bumps.push({ tenantId: affected.tenantId, operationKey, scope: affected.scope,
        eventId, eventType, actorId: actor, recordType: kind, recordId });
    }
    for (const bump of bumps.sort((left, right) =>
      `${left.tenantId}:${left.scope.scopeType}:${left.scope.scopeId}`.localeCompare(
        `${right.tenantId}:${right.scope.scopeType}:${right.scope.scopeId}`))) {
      await bumpScope(tx, bump);
    }
  }
  const result: TransferReceipt = { id: recordId, revision, changed, alreadyApplied: false,
    fromTenantId, toTenantId, fromScope };
  for (const tenantId of [...new Set([fromTenantId, toTenantId])].sort()) {
    await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
      principalType: principal.kind, principalId: actor,
      action: `${kind}.transfer`, targetType: kind, targetId: recordId,
      payloadHash: prepared.payloadHash, resultJson: result });
  }
  return { id: recordId, revision, changed, alreadyApplied: false };
}

export async function commitTransfer(prepared: PreparedTransfer,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitTransferInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitTransferInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The transfer could not commit");
}
