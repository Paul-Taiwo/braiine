import { lockKeys, lockPreparedKeys } from "./core/locks.js";
import { flushExtractedBatch } from "./connector.js";
import { ExtractedBatch, bumpOrQueue, bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { Principal, Scope, actorId, assertCanWriteFolder, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { writeArtifactChunksInTransaction } from "./core/vectors.js";
import { CommitResult } from "./facts.js";
import { folderIdentity } from "./folders.js";
import { TransferReceipt, readTransferReceipt } from "./transfers.js";
import { continuityNow } from "./clock.js";
import { ArtifactCreateWrite, ArtifactCreateWriteSchema, ArtifactDeleteWrite, ArtifactDeleteWriteSchema, ArtifactLifecycleWrite, ArtifactLifecycleWriteSchema, ArtifactReparentWrite, ArtifactReparentWriteSchema, ArtifactUpdateWrite, ArtifactUpdateWriteSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";

export type ArtifactReparentOperation = ArtifactReparentWrite & { principal: Principal };

export type PreparedArtifactReparent = {
  operation: ArtifactReparentOperation;
  scope: Scope;
  payloadHash: string;
  observedArtifactHash: string;
  observedTargetFolderHash: string | null;
  observedSourceFolderId: string | null;
};

export function artifactSnapshotHash(row: NonNullable<Awaited<ReturnType<typeof prisma.artifact.findUnique>>>): string {
  return hash([row.id, row.tenantId, row.name, row.artifactType, row.storageKey,
    row.visibility, row.scopeType, row.scopeId, row.projectId, row.folderId,
    row.storedBy, row.updatedAt.toISOString()]);
}

export async function prepareArtifactReparent(raw: ArtifactReparentOperation): Promise<PreparedArtifactReparent> {
  const parsed = ArtifactReparentWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId: operation.tenantId, id: operation.artifactId } } });
  if (!artifact) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact is unavailable");
  const folder = operation.folderId
    ? await prisma.knowledgeFolder.findUnique({ where: { id: operation.folderId } }) : null;
  return { operation, scope: scopeOf(artifact),
    payloadHash: hash([parsed, raw.principal.kind, actorId(raw.principal)]),
    observedArtifactHash: artifactSnapshotHash(artifact),
    observedTargetFolderHash: folderIdentity(folder),
    observedSourceFolderId: artifact.folderId };
}

export async function commitArtifactReparentInTransaction(prepared: PreparedArtifactReparent,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, artifactId, folderId, operationKey } = operation;
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  const keys = [`artifact:id:${artifactId}`, `operation:${operationKey}`];
  if (folderId) keys.push(`folder:id:${folderId}`);
  if (prepared.observedSourceFolderId) keys.push(`folder:id:${prepared.observedSourceFolderId}`);
  await lockKeys(tx, tenantId, [...new Set(keys)].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another artifact command");
  }
  const artifact = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  const folder = folderId ? await tx.knowledgeFolder.findUnique({ where: { id: folderId } }) : null;
  if (!artifact || artifactSnapshotHash(artifact) !== prepared.observedArtifactHash
    || folderIdentity(folder) !== prepared.observedTargetFolderHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact or target folder changed after preparation");
  }
  if (!equalScope(scopeOf(artifact), scope)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact scope changed");
  }
  if (operation.principal.kind === "connection"
    && artifact.storedBy !== actorId(operation.principal)) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another actor owns the artifact");
  }
  assertCanWriteFolder(operation.principal, folder);
  if (folderId && (!folder || folder.tenantId !== tenantId
    || folder.scopeType !== scope.scopeType || folder.scopeId !== scope.scopeId)) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The folder and artifact must have the same tenant and scope");
  }
  const changed = artifact.folderId !== folderId;
  if (changed) {
    const actor = actorId(operation.principal);
    await tx.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } }, data: {
      folderId, storedBy: operation.principal.kind !== "connection"
        && artifact.storedBy?.startsWith("connection:") ? actor : artifact.storedBy,
      updatedAt: continuityNow()
    } });
    const eventType = "knowledge.artifact_moved";
    const eventId = await recordAudit(tx, { tenantId, operationKey,
      recordType: "artifact", recordId: artifactId, scope, eventType, actorId: actor,
      payload: { id: artifactId, fromFolderId: artifact.folderId, toFolderId: folderId } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "artifact", recordId: artifactId });
  }
  const result: CommitResult = { id: artifactId, revision: 0, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actorId(operation.principal),
    action: "artifact.reparent", targetType: "artifact", targetId: artifactId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitArtifactReparent(prepared: PreparedArtifactReparent,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitArtifactReparentInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitArtifactReparentInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact write could not commit");
}

export type ArtifactLifecycleOperation = ArtifactLifecycleWrite & { principal: Principal };

export type PreparedArtifactLifecycle = {
  operation: ArtifactLifecycleOperation;
  scope: Scope;
  payloadHash: string;
  observedArtifactHash: string;
};

export async function prepareArtifactLifecycle(raw: ArtifactLifecycleOperation): Promise<PreparedArtifactLifecycle> {
  const parsed = ArtifactLifecycleWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId: operation.tenantId, id: operation.artifactId } } });
  if (!artifact) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact is unavailable");
  return { operation, scope: scopeOf(artifact),
    payloadHash: hash([parsed, raw.principal.kind, actorId(raw.principal)]),
    observedArtifactHash: artifactSnapshotHash(artifact) };
}

export async function commitArtifactLifecycleInTransaction(prepared: PreparedArtifactLifecycle,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, artifactId, operationKey, kind } = operation;
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`artifact:id:${artifactId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another artifact command");
  }
  const artifact = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  if (!artifact || artifactSnapshotHash(artifact) !== prepared.observedArtifactHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact changed after preparation");
  }
  if (operation.principal.kind === "connection" && artifact.storedBy !== actorId(operation.principal)) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another actor owns the artifact");
  }
  const actor = actorId(operation.principal);
  const meta = artifact.parsedMeta && typeof artifact.parsedMeta === "object"
    && !Array.isArray(artifact.parsedMeta)
    ? { ...artifact.parsedMeta } : {};
  let visibility: string;
  if (kind === "artifact.archive") {
    visibility = "archived";
    if (artifact.visibility !== "archived") {
      meta.continuityArchiveVisibility = ["private", "project", "org"].includes(artifact.visibility)
        ? artifact.visibility : "private";
    }
  } else {
    visibility = artifact.visibility === "archived"
      ? (["private", "project", "org"].includes(String(meta.continuityArchiveVisibility))
        ? String(meta.continuityArchiveVisibility) : "private")
      : artifact.visibility;
    if (artifact.visibility === "archived") delete meta.continuityArchiveVisibility;
  }
  const storedBy = (kind === "artifact.archive" || artifact.visibility === "archived")
    && operation.principal.kind !== "connection"
    && artifact.storedBy?.startsWith("connection:") ? actor : artifact.storedBy;
  const changed = artifact.visibility !== visibility || artifact.storedBy !== storedBy;
  if (changed) {
    await tx.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } },
      data: { visibility, storedBy, parsedMeta: meta,
        vectorized: visibility === "archived" ? false : artifact.vectorized,
        chunkCount: visibility === "archived" ? 0 : artifact.chunkCount,
        updatedAt: continuityNow() } });
    if (visibility === "archived") {
      await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "artifacts",
        sourceId: { startsWith: `${artifactId}:chunk:` } } });
    } else if (artifact.visibility === "archived" && artifact.mimeType.startsWith("text/")) {
      await tx.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
        queueName: "artifact-index", jobKey: `${artifactId}:restore:${operationKey}`,
        payloadJson: { tenantId, artifactId, storageKey: artifact.storageKey },
        status: "pending", availableAt: continuityNow() } });
    }
    const eventType = kind === "artifact.archive"
      ? "knowledge.artifact_archived" : "knowledge.artifact_restored";
    const eventId = await recordAudit(tx, { tenantId, operationKey,
      recordType: "artifact", recordId: artifactId, scope, eventType, actorId: actor,
      payload: { id: artifactId } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "artifact", recordId: artifactId });
  }
  const result: CommitResult = { id: artifactId, revision: 0, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: kind, targetType: "artifact", targetId: artifactId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitArtifactLifecycle(prepared: PreparedArtifactLifecycle,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitArtifactLifecycleInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitArtifactLifecycleInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact write could not commit");
}

export type ArtifactCreateOperation = ArtifactCreateWrite & { principal: Principal };

export type PreparedArtifactCreate = {
  operation: ArtifactCreateOperation;
  payloadHash: string;
  observedFolderHash: string | null;
};

export async function prepareArtifactCreate(raw: ArtifactCreateOperation): Promise<PreparedArtifactCreate> {
  const parsed = ArtifactCreateWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const folder = operation.folderId
    ? await prisma.knowledgeFolder.findUnique({ where: { id: operation.folderId } }) : null;
  return { operation, payloadHash: hash([{ ...parsed, storageKey: null },
    raw.principal.kind, actorId(raw.principal)]),
    observedFolderHash: folderIdentity(folder) };
}

export async function commitArtifactCreateInTransaction(prepared: PreparedArtifactCreate,
  tx: Prisma.TransactionClient, batch?: ExtractedBatch,
  duplicateSourceId?: string): Promise<CommitResult> {
  const { operation } = prepared;
  const { tenantId, artifactId, operationKey, folderId, scope } = operation;
  if (scope.scopeType === "org" && scope.scopeId !== tenantId) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The organization scope must match the tenant");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  const keys = [`artifact:id:${artifactId}`, `operation:${operationKey}`];
  if (folderId) keys.push(`folder:id:${folderId}`);
  await lockKeys(tx, tenantId, keys.sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    const replay = replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another artifact command");
    await tx.continuityOutbox.updateMany({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: operation.storageKey, status: "pending" },
      data: { availableAt: continuityNow() } });
    return replay;
  }
  const existing = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  if (existing) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact ID already exists");
  const folder = folderId ? await tx.knowledgeFolder.findUnique({ where: { id: folderId } }) : null;
  if (folderIdentity(folder) !== prepared.observedFolderHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact folder changed after preparation");
  }
  assertCanWriteFolder(operation.principal, folder);
  if (folderId && (!folder || folder.tenantId !== tenantId
    || folder.scopeType !== scope.scopeType || folder.scopeId !== scope.scopeId)) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The folder and artifact must have the same tenant and scope");
  }
  const actor = actorId(operation.principal);
  if (operation.principal.kind === "connection" && operation.storedBy !== actor) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "The connection must own its artifact");
  }
  await tx.artifact.create({ data: { id: artifactId, tenantId,
    name: operation.name, description: operation.description ?? null,
    artifactType: operation.artifactType, mimeType: operation.mimeType,
    storageKey: operation.storageKey, sizeBytes: BigInt(operation.sizeBytes),
    visibility: operation.visibility, scopeType: scope.scopeType, scopeId: scope.scopeId,
    projectId: scope.scopeType === "project" ? scope.scopeId : null,
    parsedMeta: operation.parsedMeta as Prisma.InputJsonValue,
    storedBy: operation.storedBy, folderId: folderId ?? null, path: operation.path ?? null,
    createdAt: continuityNow(), updatedAt: continuityNow(),
  } });
  const eventType = "knowledge.artifact_created";
  const auditOperationKey = batch?.operationKey ?? operationKey;
  const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
    recordType: "artifact", recordId: artifactId, scope, eventType, actorId: actor,
    payload: { id: artifactId, name: operation.name, artifactType: operation.artifactType,
      ...(duplicateSourceId ? { sourceArtifactId: duplicateSourceId } : {}) } });
  await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope, eventId, eventType,
    actorId: actor, recordType: "artifact", recordId: artifactId }, batch);
  const result: CommitResult = { id: artifactId, revision: 0, changed: true, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: "artifact.create", targetType: "artifact", targetId: artifactId,
    payloadHash: prepared.payloadHash, resultJson: result });
  const cleanupIntent = await tx.continuityOutbox.updateMany({ where: { tenantId,
    queueName: "storage-cleanup", jobKey: operation.storageKey, status: "pending" },
    data: { status: "sent", sentAt: continuityNow() } });
  if (cleanupIntent.count !== 1) {
    throw new ContinuityWriteError("INVALID_OPERATION", "The artifact upload has no cleanup intent");
  }
  if (operation.shouldIndex && operation.mimeType.startsWith("text/")) {
    await tx.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
      queueName: "artifact-index", jobKey: `${artifactId}:${hash([operation.storageKey])}`,
      payloadJson: { tenantId, artifactId, storageKey: operation.storageKey },
      status: "pending", availableAt: continuityNow() } });
  }
  return result;
}

export async function commitArtifactCreate(prepared: PreparedArtifactCreate,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitArtifactCreateInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitArtifactCreateInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact write could not commit");
}

export type ArtifactDuplicateOperation = {
  tenantId: string;
  sourceArtifactId: string;
  artifactId: string;
  artifactType: ArtifactCreateWrite["artifactType"];
  operationKey: string;
  principal: Principal;
};

export type ArtifactRow = NonNullable<Awaited<ReturnType<typeof prisma.artifact.findUnique>>>;

export type PreparedArtifactDuplicate = {
  operation: ArtifactDuplicateOperation;
  payloadHash: string;
  scope: Scope;
  source: ArtifactRow | null;
  observedSourceHash: string | null;
};

export async function prepareArtifactDuplicate(operation: ArtifactDuplicateOperation): Promise<PreparedArtifactDuplicate> {
  const { tenantId, sourceArtifactId, artifactId, artifactType, operationKey, principal } = operation;
  if (principal.kind !== "user" || !tenantId || !sourceArtifactId || !artifactId || !operationKey
    || sourceArtifactId === artifactId) {
    throw new ContinuityWriteError("INVALID_OPERATION", "The artifact duplicate command is invalid");
  }
  const payloadHash = hash([tenantId, sourceArtifactId, artifactId, artifactType,
    principal.kind, actorId(principal)]);
  const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  const source = receipt ? null : await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId, id: sourceArtifactId } } });
  const saved = receipt?.resultJson as { scope?: Scope } | null;
  const scope = saved?.scope ?? (source ? scopeOf(source) : null);
  if (!scope || (!receipt && source?.artifactType !== artifactType)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The source artifact is unavailable");
  }
  return { operation, payloadHash, scope, source,
    observedSourceHash: source ? artifactSnapshotHash(source) : null };
}

export async function commitArtifactDuplicateInTransaction(prepared: PreparedArtifactDuplicate,
  created: PreparedArtifactCreate | undefined,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, scope, source, payloadHash } = prepared;
  const { tenantId, sourceArtifactId, artifactId, operationKey, principal } = operation;
  await authorizeScope(tx, principal, tenantId, scope, scope);
  const childOperationKey = `${operationKey}:create`;
  const keys = [`artifact:id:${sourceArtifactId}`, `artifact:id:${artifactId}`,
    `operation:${operationKey}`, `operation:${childOperationKey}`];
  if (source?.folderId) keys.push(`folder:id:${source.folderId}`);
  await lockKeys(tx, tenantId, keys.sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== "artifact.duplicate" || receipt.targetId !== artifactId
      || receipt.principalId !== actorId(principal)) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another artifact command");
    }
    return replayCommitReceipt(receipt, payloadHash, "The operation key belongs to another artifact command");
  }
  if (!source || !created || created.operation.tenantId !== tenantId
    || created.operation.artifactId !== artifactId
    || created.operation.operationKey !== childOperationKey
    || created.operation.principal.kind !== "user"
    || actorId(created.operation.principal) !== actorId(principal)
    || !equalScope(created.operation.scope, scope)
    || created.operation.artifactType !== operation.artifactType
    || created.operation.storedBy !== actorId(principal)
    || created.operation.folderId !== source.folderId) {
    throw new ContinuityWriteError("INVALID_OPERATION", "The artifact copy does not match its source");
  }
  await tx.$queryRaw`
    SELECT id FROM artifacts WHERE tenant_id = ${tenantId} AND id = ${sourceArtifactId} FOR SHARE
  `;
  const current = await tx.artifact.findUnique({ where: { tenantId_id: {
    tenantId, id: sourceArtifactId } } });
  if (!current || artifactSnapshotHash(current) !== prepared.observedSourceHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The source artifact changed after preparation");
  }
  const batch: ExtractedBatch = { operationKey, bumps: [],
    anchorRecord: { recordType: "artifact", recordId: artifactId } };
  const result = await commitArtifactCreateInTransaction(created, tx, batch, sourceArtifactId);
  if (result.alreadyApplied) {
    throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The artifact copy exists without its duplicate receipt");
  }
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: principal.kind, principalId: actorId(principal),
    action: "artifact.duplicate", targetType: "artifact", targetId: artifactId,
    payloadHash, resultJson: { ...result, scope } });
  await flushExtractedBatch(tx, batch);
  return result;
}

export async function commitArtifactDuplicate(prepared: PreparedArtifactDuplicate,
  created?: PreparedArtifactCreate): Promise<CommitResult> {
  return withRetry(async () => {
      return await prisma.$transaction((tx) => commitArtifactDuplicateInTransaction(prepared, created, tx),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact copy could not commit");
}

export type ArtifactTransferOperation = {
  fromTenantId: string;
  toTenantId: string;
  artifactId: string;
  toScope: Scope;
  operationKey: string;
  principal: { kind: "user"; userId: string };
};

export type PreparedArtifactTransfer = {
  operation: ArtifactTransferOperation;
  fromScope: Scope;
  payloadHash: string;
  source: ArtifactRow | null;
  observedArtifactHash: string | null;
  uploads: Array<{ id: string; storageKey: string; updatedAt: string }>;
};

export type ArtifactTransferStaging = {
  artifactStorageKey: string;
  uploadStorageKeys: Array<{ id: string; storageKey: string }>;
};

export async function prepareArtifactTransfer(operation: ArtifactTransferOperation): Promise<PreparedArtifactTransfer> {
  const { fromTenantId, toTenantId, artifactId, toScope, operationKey, principal } = operation;
  if (!fromTenantId || !toTenantId || !artifactId || !operationKey || operationKey.length > 255
    || !principal.userId || !toScope.scopeId
    || !["org", "individual", "project"].includes(toScope.scopeType)
    || (toScope.scopeType === "org" && toScope.scopeId !== toTenantId)) {
    throw new ContinuityWriteError("INVALID_OPERATION", "The artifact transfer command is invalid");
  }
  const payloadHash = hash([fromTenantId, toTenantId, artifactId, toScope,
    principal.kind, actorId(principal)]);
  const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId: fromTenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== "artifact.transfer" || receipt.targetId !== artifactId
      || receipt.payloadHash !== payloadHash || receipt.principalId !== principal.userId) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The transfer operation key belongs to another request");
    }
    const saved = readTransferReceipt(receipt.resultJson);
    return { operation, fromScope: saved.fromScope, payloadHash,
      source: null, observedArtifactHash: null, uploads: [] };
  }
  const source = await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId: fromTenantId, id: artifactId } } });
  if (!source) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact is unavailable");
  const uploads = await prisma.documentUpload.findMany({ where: {
    tenantId: fromTenantId, artifactId }, orderBy: { id: "asc" },
    select: { id: true, storageKey: true, updatedAt: true } });
  return { operation, fromScope: scopeOf(source), payloadHash, source,
    observedArtifactHash: artifactSnapshotHash(source),
    uploads: uploads.map((upload) => ({ id: upload.id, storageKey: upload.storageKey,
      updatedAt: upload.updatedAt.toISOString() })) };
}

export async function commitArtifactTransferInTransaction(prepared: PreparedArtifactTransfer,
  staging: ArtifactTransferStaging | undefined, tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, fromScope } = prepared;
  const { fromTenantId, toTenantId, artifactId, toScope, operationKey, principal } = operation;
  const scopes = new Map<string, { tenantId: string; scope: Scope }>();
  for (const affected of [
    { tenantId: fromTenantId, scope: fromScope },
    { tenantId: toTenantId, scope: toScope },
  ]) scopes.set(`${affected.tenantId}:${affected.scope.scopeType}:${affected.scope.scopeId}`, affected);
  for (const affected of [...scopes.values()].sort((left, right) =>
    `${left.tenantId}:${left.scope.scopeType}:${left.scope.scopeId}`.localeCompare(
      `${right.tenantId}:${right.scope.scopeType}:${right.scope.scopeId}`))) {
    await authorizeScope(tx, principal, affected.tenantId, affected.scope, null);
  }
  const locks: Array<{ namespace: "continuity"; tenantId: string; key: string }> = [];
  for (const tenantId of [...new Set([fromTenantId, toTenantId])].sort()) {
    for (const key of [`artifact:id:${artifactId}`, `operation:${operationKey}`,
      ...(prepared.source?.folderId ? [`folder:id:${prepared.source.folderId}`] : []),
      ...prepared.uploads.map((upload) => `upload:id:${upload.id}`)]) {
      locks.push({ namespace: "continuity", tenantId, key });
    }
  }
  await lockPreparedKeys(tx, locks);
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId: fromTenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== "artifact.transfer" || receipt.targetId !== artifactId
      || receipt.payloadHash !== prepared.payloadHash || receipt.principalId !== principal.userId) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The transfer operation key belongs to another request");
    }
    const saved = readTransferReceipt(receipt.resultJson);
    return { id: saved.id, revision: saved.revision, changed: saved.changed, alreadyApplied: true };
  }
  if (fromTenantId !== toTenantId) {
    const destinationReceipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId: toTenantId, operationKey } } });
    if (destinationReceipt) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The destination operation key belongs to another request");
    }
  }
  const artifact = await tx.artifact.findUnique({ where: { tenantId_id: {
    tenantId: fromTenantId, id: artifactId } } });
  if (!artifact || artifactSnapshotHash(artifact) !== prepared.observedArtifactHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact changed after preparation");
  }
  const uploads = await tx.documentUpload.findMany({ where: { tenantId: fromTenantId, artifactId },
    orderBy: { id: "asc" }, select: { id: true, storageKey: true, updatedAt: true } });
  if (hash(uploads.map((upload) => [upload.id, upload.storageKey, upload.updatedAt.toISOString()]))
    !== hash(prepared.uploads.map((upload) => [upload.id, upload.storageKey, upload.updatedAt]))) {
    throw new ContinuityWriteError("STALE_PREPARE", "The linked uploads changed after preparation");
  }
  const crossTenant = fromTenantId !== toTenantId;
  const changed = crossTenant || !equalScope(fromScope, toScope);
  if (crossTenant) {
    if (!staging || !staging.artifactStorageKey.startsWith(`${toTenantId}/artifacts/${artifactId}/`)
      || staging.uploadStorageKeys.length !== uploads.length
      || uploads.some((upload) => !staging.uploadStorageKeys.some((copy) =>
        copy.id === upload.id && copy.storageKey.startsWith(`${toTenantId}/uploads/${upload.id}/`)))) {
      throw new ContinuityWriteError("INVALID_OPERATION", "The artifact objects were not staged for transfer");
    }
    const destination = await tx.artifact.findUnique({ where: { tenantId_id: {
      tenantId: toTenantId, id: artifactId } }, select: { id: true } });
    const indexed = await tx.vectorRecord.findFirst({ where: { tenantId: toTenantId,
      sourceTable: "artifacts", sourceId: { startsWith: `${artifactId}:chunk:` } },
      select: { vectorId: true } });
    if (destination || indexed) {
      throw new ContinuityWriteError("VERSION_CONFLICT", "The destination already contains this artifact id");
    }
  }
  if (changed) {
    const destinationVisibility = toScope.scopeType === "org" ? "org"
      : toScope.scopeType === "project" ? "project" : "private";
    const visibility = artifact.visibility === "archived" ? "archived" : destinationVisibility;
    const projectId = toScope.scopeType === "project" ? toScope.scopeId : null;
    const parsedMeta = artifact.parsedMeta && typeof artifact.parsedMeta === "object"
      && !Array.isArray(artifact.parsedMeta) ? { ...artifact.parsedMeta } : {};
    if (visibility === "archived") parsedMeta.continuityArchiveVisibility = destinationVisibility;
    const storedBy = artifact.storedBy?.startsWith("connection:") ? principal.userId : artifact.storedBy;
    const folderId = equalScope(fromScope, toScope) && !crossTenant ? artifact.folderId : null;
    if (crossTenant) {
      await tx.artifact.delete({ where: { tenantId_id: { tenantId: fromTenantId, id: artifactId } } });
      await tx.artifact.create({ data: { ...artifact, tenantId: toTenantId,
        storageKey: staging!.artifactStorageKey, scopeType: toScope.scopeType,
        scopeId: toScope.scopeId, projectId,
        folderId, visibility, storedBy,
        parsedMeta: parsedMeta as Prisma.InputJsonValue,
        updatedAt: continuityNow() } });
      for (const upload of uploads) {
        const copy = staging!.uploadStorageKeys.find((item) => item.id === upload.id)!;
        await tx.documentUpload.update({ where: { id: upload.id }, data: {
          tenantId: toTenantId, storageKey: copy.storageKey, updatedAt: continuityNow() } });
      }
    } else {
      await tx.artifact.update({ where: { tenantId_id: { tenantId: fromTenantId, id: artifactId } },
        data: { scopeType: toScope.scopeType, scopeId: toScope.scopeId,
          projectId, folderId, visibility, storedBy, parsedMeta,
          updatedAt: continuityNow() } });
    }
    const vectors = await tx.vectorRecord.findMany({ where: { tenantId: fromTenantId,
      sourceTable: "artifacts", sourceId: { startsWith: `${artifactId}:chunk:` } },
      select: { vectorId: true, sourceId: true, metadataJson: true } });
    for (const vector of vectors) {
      const meta = vector.metadataJson && typeof vector.metadataJson === "object"
        && !Array.isArray(vector.metadataJson) ? vector.metadataJson : {};
      await tx.vectorRecord.update({ where: { vectorId: vector.vectorId }, data: {
        tenantId: toTenantId,
        vectorId: crossTenant
          ? createHash("sha256").update(`${toTenantId}:artifacts:${vector.sourceId}`).digest("hex")
          : vector.vectorId,
        metadataJson: { ...meta, scopeType: toScope.scopeType, scopeId: toScope.scopeId,
          projectId } } });
    }
    if (crossTenant) {
      const oldKeys = [artifact.storageKey, ...uploads.map((upload) => upload.storageKey)];
      for (const key of new Set(oldKeys)) {
        if (!key.startsWith(`${fromTenantId}/`)) continue;
        await tx.continuityOutbox.upsert({ where: { tenantId_queueName_jobKey: {
          tenantId: fromTenantId, queueName: "storage-cleanup", jobKey: key } },
          create: { id: randomUUID(), tenantId: fromTenantId, queueName: "storage-cleanup",
            jobKey: key, payloadJson: { storageKey: key }, status: "pending",
            availableAt: continuityNow() },
          update: { status: "pending", availableAt: continuityNow(), sentAt: null } });
      }
      for (const key of [staging!.artifactStorageKey,
        ...staging!.uploadStorageKeys.map((upload) => upload.storageKey)]) {
        await tx.continuityOutbox.updateMany({ where: { tenantId: toTenantId,
          queueName: "storage-cleanup", jobKey: key, status: "pending" },
          data: { status: "sent", sentAt: continuityNow() } });
      }
    }
    const eventType = "knowledge.artifact_transferred";
    const actor = principal.userId;
    for (const affected of [...scopes.values()].sort((left, right) =>
      `${left.tenantId}:${left.scope.scopeType}:${left.scope.scopeId}`.localeCompare(
        `${right.tenantId}:${right.scope.scopeType}:${right.scope.scopeId}`))) {
      const eventId = await recordAudit(tx, { tenantId: affected.tenantId, operationKey,
        recordType: "artifact", recordId: artifactId, scope: affected.scope,
        eventType, actorId: actor,
        payload: { id: artifactId, fromTenantId, fromScope, toTenantId, toScope } });
      await bumpScope(tx, { tenantId: affected.tenantId, operationKey, scope: affected.scope,
        eventId, eventType, actorId: actor, recordType: "artifact", recordId: artifactId });
    }
  }
  const result: TransferReceipt = { id: artifactId, revision: 0, changed,
    alreadyApplied: false, fromTenantId, toTenantId, fromScope };
  for (const tenantId of [...new Set([fromTenantId, toTenantId])].sort()) {
    await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
      principalType: principal.kind, principalId: principal.userId,
      action: "artifact.transfer", targetType: "artifact", targetId: artifactId,
      payloadHash: prepared.payloadHash, resultJson: result });
  }
  return result;
}

export async function commitArtifactTransfer(prepared: PreparedArtifactTransfer,
  staging?: ArtifactTransferStaging): Promise<CommitResult> {
  return withRetry(async () => {
      return await prisma.$transaction((tx) => commitArtifactTransferInTransaction(prepared, staging, tx),
        { timeout: 60_000, maxWait: 10_000 });
    }, "The artifact transfer could not commit");
}

export type ArtifactUpdateOperation = ArtifactUpdateWrite & { principal: Principal };

export type PreparedArtifactUpdate = {
  operation: ArtifactUpdateOperation;
  scope: Scope;
  payloadHash: string;
  observedArtifactHash: string;
};

export async function prepareArtifactUpdate(raw: ArtifactUpdateOperation): Promise<PreparedArtifactUpdate> {
  const parsed = ArtifactUpdateWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId: operation.tenantId, id: operation.artifactId } } });
  if (!artifact) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact is unavailable");
  return { operation, scope: scopeOf(artifact),
    payloadHash: hash([{ ...parsed, storageKey: null,
      expectedUpdatedAt: null, expectedStorageKey: null },
      raw.principal.kind, actorId(raw.principal)]),
    observedArtifactHash: artifactSnapshotHash(artifact) };
}

export async function commitArtifactUpdateInTransaction(prepared: PreparedArtifactUpdate,
  tx: Prisma.TransactionClient, batch?: ExtractedBatch): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, artifactId, operationKey } = operation;
  const contentChange = operation.storageKey !== undefined;
  if (contentChange !== (operation.contentHash !== undefined)
    || contentChange !== (operation.mimeType !== undefined)
    || contentChange !== (operation.sizeBytes !== undefined)) {
    throw new ContinuityWriteError("INVALID_OPERATION", "An artifact content update needs its object metadata");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`artifact:id:${artifactId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    const replay = replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another artifact command");
    if (operation.storageKey) {
      await tx.continuityOutbox.updateMany({ where: { tenantId,
        queueName: "storage-cleanup", jobKey: operation.storageKey, status: "pending" },
        data: { availableAt: continuityNow() } });
    }
    return replay;
  }
  const artifact = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  if (!artifact || artifactSnapshotHash(artifact) !== prepared.observedArtifactHash
    || artifact.updatedAt.toISOString() !== operation.expectedUpdatedAt
    || artifact.storageKey !== operation.expectedStorageKey) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact changed after preparation");
  }
  if (operation.principal.kind === "connection" && artifact.storedBy !== actorId(operation.principal)) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another actor owns the artifact");
  }
  if (operation.restoreConnectorVisibility && operation.principal.kind !== "connection") {
    throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "Only a connection can restore its archived artifact");
  }
  const name = operation.name ?? artifact.name;
  const description = operation.description === undefined ? artifact.description : operation.description;
  const visibility = operation.restoreConnectorVisibility && artifact.visibility === "archived"
    ? "org" : artifact.visibility;
  const changed = contentChange || name !== artifact.name || description !== artifact.description
    || visibility !== artifact.visibility;
  const actor = actorId(operation.principal);
  if (changed) {
    const storedBy = operation.principal.kind !== "connection"
      && artifact.storedBy?.startsWith("connection:") ? actor : artifact.storedBy;
    const priorMeta = artifact.parsedMeta && typeof artifact.parsedMeta === "object"
      && !Array.isArray(artifact.parsedMeta) ? { ...artifact.parsedMeta } : {};
    const parsedMeta = contentChange ? { ...(operation.parsedMeta ?? priorMeta) } : priorMeta;
    delete parsedMeta.pendingStorageDeletes;
    await tx.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } }, data: {
      name, description, storedBy, visibility,
      ...(contentChange ? { storageKey: operation.storageKey, mimeType: operation.mimeType,
        sizeBytes: BigInt(operation.sizeBytes!), parsedMeta: parsedMeta as Prisma.InputJsonValue,
        vectorized: false, chunkCount: 0 } : {}),
      updatedAt: continuityNow(),
    } });
    if (contentChange) {
      await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "artifacts",
        sourceId: { startsWith: `${artifactId}:chunk:` } } });
      const pending = Array.isArray(priorMeta.pendingStorageDeletes)
        ? priorMeta.pendingStorageDeletes.filter((key): key is string => typeof key === "string") : [];
      for (const key of new Set([artifact.storageKey, ...pending])) {
        if (!key.startsWith(`${tenantId}/artifacts/${artifactId}/`) || key === operation.storageKey) continue;
        await tx.continuityOutbox.upsert({ where: { tenantId_queueName_jobKey: {
          tenantId, queueName: "storage-cleanup", jobKey: key } },
          create: { id: randomUUID(), tenantId, queueName: "storage-cleanup", jobKey: key,
            payloadJson: { storageKey: key }, status: "pending", availableAt: continuityNow() },
          update: { status: "pending", availableAt: continuityNow(), sentAt: null } });
      }
    }
    const eventType = "knowledge.artifact_updated";
    const auditOperationKey = batch?.operationKey ?? operationKey;
    const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
      recordType: "artifact", recordId: artifactId, scope, eventType, actorId: actor,
      payload: { id: artifactId, name, contentChanged: contentChange } });
    await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope, eventId, eventType,
      actorId: actor, recordType: "artifact", recordId: artifactId }, batch);
  }
  const result: CommitResult = { id: artifactId, revision: 0, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: "artifact.update", targetType: "artifact", targetId: artifactId,
    payloadHash: prepared.payloadHash, resultJson: result });
  if (contentChange) {
    const cleanupIntent = await tx.continuityOutbox.updateMany({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: operation.storageKey, status: "pending" },
      data: { status: "sent", sentAt: continuityNow() } });
    if (cleanupIntent.count !== 1) {
      throw new ContinuityWriteError("INVALID_OPERATION", "The artifact upload has no cleanup intent");
    }
    if (operation.mimeType!.startsWith("text/") && !operation.inlineIndex) {
      const jobKey = `${artifactId}:${hash([operation.storageKey])}`;
      await tx.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
        queueName: "artifact-index", jobKey,
        payloadJson: { tenantId, artifactId, storageKey: operation.storageKey },
        status: "pending", availableAt: continuityNow() } });
    }
  }
  return result;
}

export async function commitArtifactUpdate(prepared: PreparedArtifactUpdate,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitArtifactUpdateInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitArtifactUpdateInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact write could not commit");
}

export type ArtifactDeleteOperation = ArtifactDeleteWrite & { principal: Principal };

export type PreparedArtifactDelete = {
  operation: ArtifactDeleteOperation;
  scope: Scope;
  payloadHash: string;
  observedArtifactHash: string | null;
};

export async function prepareArtifactDelete(raw: ArtifactDeleteOperation): Promise<PreparedArtifactDelete> {
  const parsed = ArtifactDeleteWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const receipt = await prisma.continuityOperation.findUnique({ where: {
    tenantId_operationKey: { tenantId: operation.tenantId, operationKey: operation.operationKey },
  } });
  const artifact = receipt?.action === "artifact.delete" ? null
    : await prisma.artifact.findUnique({ where: { tenantId_id: {
      tenantId: operation.tenantId, id: operation.artifactId } } });
  const receiptResult = receipt?.resultJson;
  const savedScope = receiptResult && typeof receiptResult === "object" && !Array.isArray(receiptResult)
    ? receiptResult.scope : null;
  const scope = savedScope && typeof savedScope === "object" && !Array.isArray(savedScope)
      && typeof savedScope.scopeType === "string" && typeof savedScope.scopeId === "string"
      ? { scopeType: savedScope.scopeType as Scope["scopeType"], scopeId: savedScope.scopeId }
      : artifact ? scopeOf(artifact) : null;
  if (!scope) throw new ContinuityWriteError("VERSION_CONFLICT", "The artifact is unavailable");
  return { operation, scope,
    payloadHash: hash([parsed, raw.principal.kind, actorId(raw.principal)]),
    observedArtifactHash: artifact ? artifactSnapshotHash(artifact) : null };
}

export async function commitArtifactDeleteInTransaction(prepared: PreparedArtifactDelete,
  tx: Prisma.TransactionClient, batch?: ExtractedBatch): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, artifactId, operationKey } = operation;
  const auditOperationKey = batch?.operationKey ?? operationKey;
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`artifact:id:${artifactId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another artifact command");
  }
  const artifact = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  if (!artifact || artifactSnapshotHash(artifact) !== prepared.observedArtifactHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The artifact changed after preparation");
  }
  if (operation.principal.kind === "connection" && artifact.storedBy !== actorId(operation.principal)) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another actor owns the artifact");
  }
  const uploads = await tx.documentUpload.findMany({ where: { tenantId, artifactId },
    select: { id: true, storageKey: true } });
  await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "artifacts",
    sourceId: { startsWith: `${artifactId}:chunk:` } } });
  if (uploads.length > 0) {
    await tx.documentUpload.deleteMany({ where: { tenantId,
      id: { in: uploads.map((row) => row.id) } } });
  }
  await tx.artifact.delete({ where: { tenantId_id: { tenantId, id: artifactId } } });
  const meta = artifact.parsedMeta && typeof artifact.parsedMeta === "object"
    && !Array.isArray(artifact.parsedMeta) ? artifact.parsedMeta : {};
  const pending = Array.isArray(meta.pendingStorageDeletes)
    ? meta.pendingStorageDeletes.filter((key): key is string => typeof key === "string") : [];
  const keys = [artifact.storageKey, ...uploads.map((row) => row.storageKey), ...pending];
  for (const key of new Set(keys)) {
    if (!key || !key.startsWith(`${tenantId}/`)) continue;
    await tx.continuityOutbox.upsert({ where: { tenantId_queueName_jobKey: {
      tenantId, queueName: "storage-cleanup", jobKey: key } },
      create: { id: randomUUID(), tenantId, queueName: "storage-cleanup", jobKey: key,
        payloadJson: { storageKey: key }, status: "pending", availableAt: continuityNow() },
      update: { status: "pending", availableAt: continuityNow(), sentAt: null } });
  }
  const actor = actorId(operation.principal);
  const eventType = "knowledge.artifact_deleted";
  const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
    recordType: "artifact", recordId: artifactId, scope, eventType, actorId: actor,
    payload: { id: artifactId, artifactType: artifact.artifactType } });
  await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope, eventId, eventType,
    actorId: actor, recordType: "artifact", recordId: artifactId }, batch);
  const result = { id: artifactId, revision: 0, changed: true, alreadyApplied: false, scope };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: "artifact.delete", targetType: "artifact", targetId: artifactId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitArtifactDelete(prepared: PreparedArtifactDelete,
  tx?: Prisma.TransactionClient, batch?: ExtractedBatch): Promise<CommitResult> {
  if (tx) return commitArtifactDeleteInTransaction(prepared, tx, batch);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitArtifactDeleteInTransaction(prepared, inner, batch),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact write could not commit");
}

export async function commitArtifactIndex(input: { tenantId: string; artifactId: string;
  storageKey: string; chunks: Array<{ sourceId: string; chunkText: string;
    embedding: string; metadataJson: string }> }): Promise<boolean> {
  return withRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        await lockKeys(tx, input.tenantId, [`artifact:id:${input.artifactId}`]);
        await tx.$queryRaw`SELECT id FROM artifacts WHERE tenant_id = ${input.tenantId}
          AND id = ${input.artifactId} FOR UPDATE`;
        const artifact = await tx.artifact.findUnique({ where: { tenantId_id: {
          tenantId: input.tenantId, id: input.artifactId } } });
        if (!artifact || artifact.storageKey !== input.storageKey
          || artifact.visibility === "archived") return false;
        await writeArtifactChunksInTransaction(tx, input);
        return true;
      }, { timeout: 30_000, maxWait: 10_000 });
    }, "The artifact index could not commit");
}
