import { lockKeys } from "./core/locks.js";
import { PreparedArtifactDelete, artifactSnapshotHash, commitArtifactDelete, prepareArtifactDelete } from "./artifacts.js";
import { flushExtractedBatch } from "./connector.js";
import { ExtractedBatch, bumpOrQueue, bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { Principal, Scope, actorId, assertCanWriteFolder, authorizeScope } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { CommitResult } from "./facts.js";
import { continuityNow } from "./clock.js";
import { FolderCreateWrite, FolderCreateWriteSchema, FolderDeleteWrite, FolderDeleteWriteSchema, FolderUpdateWrite, FolderUpdateWriteSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";

export type FolderCreateOperation = FolderCreateWrite & { principal: Principal };

export type PreparedFolderCreate = {
  operation: FolderCreateOperation;
  payloadHash: string;
  observedFolderHash: string | null;
  observedParentHash: string | null;
};

export function folderIdentity(row: { id: string; tenantId: string; folderKind: string;
  parentId: string | null; scopeType: string; scopeId: string } | null): string | null {
  return row ? hash([row.id, row.tenantId, row.folderKind, row.parentId,
    row.scopeType, row.scopeId]) : null;
}

export async function prepareFolderCreate(raw: FolderCreateOperation): Promise<PreparedFolderCreate> {
  const parsed = FolderCreateWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const folder = await prisma.knowledgeFolder.findUnique({ where: { id: operation.folderId } });
  const parent = operation.parentId
    ? await prisma.knowledgeFolder.findUnique({ where: { id: operation.parentId } }) : null;
  return { operation, payloadHash: hash([operation, actorId(operation.principal)]),
    observedFolderHash: folderIdentity(folder), observedParentHash: folderIdentity(parent) };
}

export async function commitFolderCreateInTransaction(prepared: PreparedFolderCreate,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation } = prepared;
  const { tenantId, folderId, operationKey, scope } = operation;
  if (operation.folderKind === "connector" && operation.principal.kind !== "connection") {
    throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "Only a connection can create its connector folder");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, null);
  const keys = [`folder:id:${folderId}`, `operation:${operationKey}`];
  if (operation.parentId) keys.push(`folder:id:${operation.parentId}`);
  await lockKeys(tx, tenantId, [...new Set(keys)].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another folder command");
  }
  const folder = await tx.knowledgeFolder.findUnique({ where: { id: folderId } });
  const parent = operation.parentId
    ? await tx.knowledgeFolder.findUnique({ where: { id: operation.parentId } }) : null;
  if (folderIdentity(folder) !== prepared.observedFolderHash
    || folderIdentity(parent) !== prepared.observedParentHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The folder or parent changed after preparation");
  }
  if (folder) throw new ContinuityWriteError("VERSION_CONFLICT", "The folder id is already in use");
  if (operation.parentId && (!parent || parent.tenantId !== tenantId
    || parent.folderKind !== operation.folderKind
    || parent.scopeType !== scope.scopeType || parent.scopeId !== scope.scopeId)) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The parent folder must have the same tenant, kind and scope");
  }
  await tx.knowledgeFolder.create({ data: { id: folderId, tenantId,
    name: operation.name, description: operation.description ?? null,
    folderKind: operation.folderKind, parentId: operation.parentId ?? null,
    scopeType: scope.scopeType, scopeId: scope.scopeId,
    createdBy: actorId(operation.principal), createdAt: continuityNow(),
    updatedAt: continuityNow(),
    importedAt: operation.folderKind === "connector" ? continuityNow() : null } });
  const actor = actorId(operation.principal);
  const eventType = "knowledge.folder_created";
  const eventId = await recordAudit(tx, { tenantId, operationKey,
    recordType: "folder", recordId: folderId, scope, eventType, actorId: actor,
    payload: { id: folderId, name: operation.name, folderKind: operation.folderKind,
      parentId: operation.parentId ?? null } });
  await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
    actorId: actor, recordType: "folder", recordId: folderId });
  const result: CommitResult = { id: folderId, revision: 0, changed: true, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: "folder.create", targetType: "folder", targetId: folderId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitFolderCreate(prepared: PreparedFolderCreate,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitFolderCreateInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitFolderCreateInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The folder write could not commit");
}

export type FolderUpdateOperation = FolderUpdateWrite & { principal: Principal };

export type PreparedFolderUpdate = {
  operation: FolderUpdateOperation;
  scope: Scope;
  payloadHash: string;
  observedHash: string;
};

export function folderContentHash(row: NonNullable<Awaited<ReturnType<typeof prisma.knowledgeFolder.findUnique>>>): string {
  return hash([folderIdentity(row), row.name, row.description, row.createdBy,
    row.sourceUrl, row.sourceCommitSha, row.importedAt?.toISOString() ?? null,
    row.updatedAt.toISOString()]);
}

export async function prepareFolderUpdate(raw: FolderUpdateOperation): Promise<PreparedFolderUpdate> {
  const parsed = FolderUpdateWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const row = await prisma.knowledgeFolder.findUnique({ where: { id: operation.folderId } });
  if (!row || row.tenantId !== operation.tenantId) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The folder is unavailable");
  }
  return { operation, scope: { scopeType: row.scopeType as Scope["scopeType"],
    scopeId: row.scopeId },
    payloadHash: hash([parsed, raw.principal.kind, actorId(raw.principal)]),
    observedHash: folderContentHash(row) };
}

export async function commitFolderUpdateInTransaction(prepared: PreparedFolderUpdate,
  tx: Prisma.TransactionClient): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, folderId, operationKey } = operation;
  if (operation.principal.kind === "connection") {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
      "A connection cannot rename a human folder");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`folder:id:${folderId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another folder command");
  }
  const row = await tx.knowledgeFolder.findUnique({ where: { id: folderId } });
  if (!row || row.tenantId !== tenantId || folderContentHash(row) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The folder changed after preparation");
  }
  assertCanWriteFolder(operation.principal, row);
  const name = operation.name ?? row.name;
  const description = operation.description === undefined ? row.description : operation.description;
  const changed = name !== row.name || description !== row.description;
  if (changed) {
    await tx.knowledgeFolder.update({ where: { id: folderId }, data: {
      name, description, updatedAt: continuityNow()
    } });
    const actor = actorId(operation.principal);
    const eventType = "knowledge.folder_updated";
    const eventId = await recordAudit(tx, { tenantId, operationKey,
      recordType: "folder", recordId: folderId, scope, eventType, actorId: actor,
      payload: { id: folderId, name } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "folder", recordId: folderId });
  }
  const result: CommitResult = { id: folderId, revision: 0, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actorId(operation.principal),
    action: "folder.update", targetType: "folder", targetId: folderId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitFolderUpdate(prepared: PreparedFolderUpdate,
  tx?: Prisma.TransactionClient): Promise<CommitResult> {
  if (tx) return commitFolderUpdateInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitFolderUpdateInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The folder write could not commit");
}

export type FolderDeleteReader = Pick<Prisma.TransactionClient, "knowledgeFolder" | "artifact">;

export async function loadFolderDeleteSnapshot(db: FolderDeleteReader, tenantId: string, folderId: string) {
  const root = await db.knowledgeFolder.findUnique({ where: { id: folderId } });
  if (!root || root.tenantId !== tenantId) return null;
  const folders = [root];
  const seen = new Set([folderId]);
  let frontier = [folderId];
  while (frontier.length > 0) {
    const children = await db.knowledgeFolder.findMany({ where: {
      parentId: { in: frontier },
    }, orderBy: { id: "asc" } });
    frontier = [];
    for (const child of children) {
      if (seen.has(child.id) || child.tenantId !== tenantId
        || child.scopeType !== root.scopeType || child.scopeId !== root.scopeId) {
        throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The folder tree crosses its scope");
      }
      seen.add(child.id);
      folders.push(child);
      frontier.push(child.id);
    }
  }
  const artifacts = await db.artifact.findMany({ where: {
    folderId: { in: [...seen] },
  }, orderBy: { id: "asc" } });
  if (artifacts.some((artifact) => artifact.tenantId !== tenantId
    || artifact.scopeType !== root.scopeType || artifact.scopeId !== root.scopeId)) {
    throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The folder contains an artifact outside its scope");
  }
  const fingerprint = hash([
    folders.map((folder) => [folder.id, folderContentHash(folder)]).sort(([left], [right]) =>
      String(left).localeCompare(String(right))),
    artifacts.map((artifact) => [artifact.id, artifactSnapshotHash(artifact)]),
  ]);
  return { root, folders, artifacts, fingerprint };
}

export type FolderDeleteOperation = FolderDeleteWrite & { principal: Principal };

export type PreparedFolderDelete = {
  operation: FolderDeleteOperation;
  scope: Scope;
  payloadHash: string;
  snapshot: NonNullable<Awaited<ReturnType<typeof loadFolderDeleteSnapshot>>> | null;
  artifacts: PreparedArtifactDelete[];
};

export type FolderDeleteResult = { id: string; changed: boolean; alreadyApplied: boolean;
  deletedArtifacts: number; deletedFolders: number; scope: Scope };

export async function prepareFolderDelete(raw: FolderDeleteOperation): Promise<PreparedFolderDelete> {
  const parsed = FolderDeleteWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  const receipt = await prisma.continuityOperation.findUnique({ where: {
    tenantId_operationKey: { tenantId: operation.tenantId, operationKey: operation.operationKey },
  } });
  const snapshot = receipt?.action === "folder.delete" ? null : await loadFolderDeleteSnapshot(prisma,
    operation.tenantId, operation.folderId);
  const result = receipt?.resultJson;
  const savedScope = result && typeof result === "object" && !Array.isArray(result)
    ? result.scope : null;
  const scope = savedScope && typeof savedScope === "object" && !Array.isArray(savedScope)
      && typeof savedScope.scopeType === "string" && typeof savedScope.scopeId === "string"
      ? { scopeType: savedScope.scopeType as Scope["scopeType"], scopeId: savedScope.scopeId }
      : snapshot
        ? { scopeType: snapshot.root.scopeType as Scope["scopeType"], scopeId: snapshot.root.scopeId }
        : null;
  if (!scope) throw new ContinuityWriteError("VERSION_CONFLICT", "The folder is unavailable");
  const artifacts = snapshot ? await Promise.all(snapshot.artifacts.map((artifact) =>
    prepareArtifactDelete({ tenantId: operation.tenantId, artifactId: artifact.id,
      operationKey: `folder-child:${hash([operation.operationKey, artifact.id])}`,
      principal: operation.principal }))) : [];
  return { operation, scope, payloadHash: hash([parsed, raw.principal.kind,
    actorId(raw.principal)]), snapshot, artifacts };
}

export async function commitFolderDeleteInTransaction(prepared: PreparedFolderDelete,
  tx: Prisma.TransactionClient, batch?: ExtractedBatch): Promise<FolderDeleteResult> {
  const { operation, scope, snapshot } = prepared;
  const { tenantId, folderId, operationKey, principal } = operation;
  await authorizeScope(tx, principal, tenantId, scope, scope);
  const keys = [`folder:id:${folderId}`, `operation:${operationKey}`];
  if (snapshot) {
    for (const folder of snapshot.folders) keys.push(`folder:id:${folder.id}`);
    for (const artifact of prepared.artifacts) {
      keys.push(`artifact:id:${artifact.operation.artifactId}`,
        `operation:${artifact.operation.operationKey}`);
    }
  }
  await lockKeys(tx, tenantId, [...new Set(keys)].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== "folder.delete" || receipt.payloadHash !== prepared.payloadHash) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another folder command");
    }
    return { ...(receipt.resultJson as FolderDeleteResult), alreadyApplied: true };
  }
  const current = await loadFolderDeleteSnapshot(tx, tenantId, folderId);
  if (!snapshot || !current || current.fingerprint !== snapshot.fingerprint) {
    throw new ContinuityWriteError("STALE_PREPARE", "The folder tree changed after preparation");
  }
  for (const folder of current.folders) assertCanWriteFolder(principal, folder);
  if (principal.kind === "connection"
    && current.folders.some((folder) => folder.createdBy !== actorId(principal))) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another actor owns a folder");
  }
  const effectiveBatch: ExtractedBatch = batch ?? { operationKey, bumps: [] };
  for (const artifact of prepared.artifacts) {
    const result = await commitArtifactDelete(artifact, tx, effectiveBatch);
    if (result.alreadyApplied) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "A folder child receipt exists without its parent receipt");
    }
  }
  await tx.knowledgeFolder.delete({ where: { id: folderId, tenantId } });
  const actor = actorId(principal);
  const auditOperationKey = batch?.operationKey ?? operationKey;
  for (const folder of current.folders) {
    const eventType = "knowledge.folder_deleted";
    const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
      recordType: "folder", recordId: folder.id, scope, eventType, actorId: actor,
      payload: { id: folder.id, name: folder.name, parentId: folder.parentId } });
    await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey,
      scope, eventId, eventType, actorId: actor, recordType: "folder",
      recordId: folder.id }, effectiveBatch);
  }
  if (!batch) await flushExtractedBatch(tx, effectiveBatch);
  const result: FolderDeleteResult = { id: folderId, changed: true, alreadyApplied: false,
    deletedArtifacts: current.artifacts.length, deletedFolders: current.folders.length, scope };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: principal.kind, principalId: actor,
    action: "folder.delete", targetType: "folder", targetId: folderId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitFolderDelete(prepared: PreparedFolderDelete,
  tx?: Prisma.TransactionClient, batch?: ExtractedBatch): Promise<FolderDeleteResult> {
  if (tx) return commitFolderDeleteInTransaction(prepared, tx, batch);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitFolderDeleteInTransaction(prepared, inner, batch),
        { timeout: 60_000, maxWait: 10_000 });
    }, "The folder delete could not commit");
}
