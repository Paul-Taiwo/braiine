import { lockKeys } from "./core/locks.js";
import { flushExtractedBatch } from "./connector.js";
import { ExtractedBatch, bumpOrQueue, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { Principal, actorId, authorizeScope } from "./core/principals.js";
import { writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { continuityNow } from "./clock.js";
import { SkillImportWrite, SkillImportWriteSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

export type SkillImportOperation = SkillImportWrite & { principal: Principal };

export type PreparedSkillImport = {
  operation: SkillImportOperation;
  payloadHash: string;
};

export type SkillImportResult = { folderId: string; fileCount: number;
  sourceCommitSha: string | null; alreadyApplied: boolean };

export function prepareSkillImport(raw: SkillImportOperation): PreparedSkillImport {
  const parsed = SkillImportWriteSchema.parse(raw);
  const operation = { ...parsed, principal: raw.principal };
  if (operation.scope.scopeType === "org" && operation.scope.scopeId !== operation.tenantId) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The organization scope must match the tenant");
  }
  const folderIds = new Set<string>();
  for (const folder of operation.folders) {
    if (folderIds.has(folder.id)
      || (folder.id === operation.rootFolderId) !== (folder.parentId === null)
      || (folder.parentId !== null && !folderIds.has(folder.parentId))) {
      throw new ContinuityWriteError("INVALID_OPERATION", "The imported folder tree is invalid");
    }
    folderIds.add(folder.id);
  }
  if (!folderIds.has(operation.rootFolderId)) {
    throw new ContinuityWriteError("INVALID_OPERATION", "The imported root is missing");
  }
  const artifactIds = new Set<string>();
  for (const artifact of operation.artifacts) {
    if (artifactIds.has(artifact.id) || !folderIds.has(artifact.folderId)
      || !artifact.storageKey.startsWith(`${operation.tenantId}/artifacts/${artifact.id}/`)) {
      throw new ContinuityWriteError("INVALID_OPERATION", "An imported artifact is invalid");
    }
    artifactIds.add(artifact.id);
  }
  return { operation, payloadHash: hash([{ ...parsed,
    artifacts: parsed.artifacts.map((artifact) => ({ ...artifact, storageKey: null })) },
    raw.principal.kind, actorId(raw.principal)]) };
}

export async function commitSkillImportInTransaction(prepared: PreparedSkillImport,
  tx: Prisma.TransactionClient): Promise<SkillImportResult> {
  const { operation, payloadHash } = prepared;
  const { tenantId, operationKey, scope } = operation;
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  const keys = [`operation:${operationKey}`,
    ...operation.folders.map((folder) => `folder:id:${folder.id}`),
    ...operation.artifacts.map((artifact) => `artifact:id:${artifact.id}`)];
  await lockKeys(tx, tenantId, [...new Set(keys)].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    if (receipt.action !== "skill.import" || receipt.payloadHash !== payloadHash) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another import");
    }
    for (const artifact of operation.artifacts) {
      await tx.continuityOutbox.updateMany({ where: { tenantId,
        queueName: "storage-cleanup", jobKey: artifact.storageKey, status: "pending" },
        data: { availableAt: continuityNow() } });
    }
    return { ...(receipt.resultJson as SkillImportResult), alreadyApplied: true };
  }
  const existingFolders = await tx.knowledgeFolder.count({ where: {
    id: { in: operation.folders.map((folder) => folder.id) },
  } });
  const existingArtifacts = await tx.artifact.count({ where: { tenantId,
    id: { in: operation.artifacts.map((artifact) => artifact.id) } } });
  if (existingFolders || existingArtifacts) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "An imported ID is already in use");
  }
  const actor = actorId(operation.principal);
  const batch: ExtractedBatch = { operationKey, bumps: [] };
  for (const folder of operation.folders) {
    await tx.knowledgeFolder.create({ data: { id: folder.id, tenantId,
      name: folder.name, description: folder.description,
      folderKind: "skills", parentId: folder.parentId,
      scopeType: scope.scopeType, scopeId: scope.scopeId,
      createdBy: actor, sourceUrl: folder.id === operation.rootFolderId
        ? operation.sourceUrl : null,
      sourceCommitSha: folder.id === operation.rootFolderId
        ? operation.sourceCommitSha : null,
      importedAt: folder.id === operation.rootFolderId ? continuityNow() : null,
      createdAt: continuityNow(), updatedAt: continuityNow() } });
    const eventType = "knowledge.folder_created";
    const eventId = await recordAudit(tx, { tenantId, operationKey,
      recordType: "folder", recordId: folder.id, scope, eventType, actorId: actor,
      payload: { id: folder.id, name: folder.name, parentId: folder.parentId } });
    await bumpOrQueue(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "folder", recordId: folder.id }, batch);
  }
  for (const artifact of operation.artifacts) {
    await tx.artifact.create({ data: { id: artifact.id, tenantId,
      name: artifact.name, description: artifact.description,
      artifactType: "skill", mimeType: artifact.mimeType,
      storageKey: artifact.storageKey, sizeBytes: BigInt(artifact.sizeBytes),
      visibility: scope.scopeType === "org" ? "org"
        : scope.scopeType === "project" ? "project" : "private",
      scopeType: scope.scopeType, scopeId: scope.scopeId,
      projectId: scope.scopeType === "project" ? scope.scopeId : null,
      parsedMeta: artifact.parsedMeta as Prisma.InputJsonValue,
      storedBy: actor, folderId: artifact.folderId,
      createdAt: continuityNow(), updatedAt: continuityNow() } });
    const cleanupIntent = await tx.continuityOutbox.updateMany({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: artifact.storageKey, status: "pending" },
      data: { status: "sent", sentAt: continuityNow() } });
    if (cleanupIntent.count !== 1) {
      throw new ContinuityWriteError("INVALID_OPERATION", "An import upload has no cleanup intent");
    }
    const eventType = "knowledge.artifact_created";
    const eventId = await recordAudit(tx, { tenantId, operationKey,
      recordType: "artifact", recordId: artifact.id, scope, eventType, actorId: actor,
      payload: { id: artifact.id, name: artifact.name, artifactType: "skill" } });
    await bumpOrQueue(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "artifact", recordId: artifact.id }, batch);
    if (artifact.shouldIndex && artifact.mimeType.startsWith("text/")) {
      await tx.continuityOutbox.create({ data: { id: randomUUID(), tenantId,
        queueName: "artifact-index", jobKey: `${artifact.id}:${hash([artifact.storageKey])}`,
        payloadJson: { tenantId, artifactId: artifact.id,
          storageKey: artifact.storageKey }, status: "pending", availableAt: continuityNow() } });
    }
  }
  await flushExtractedBatch(tx, batch);
  const result: SkillImportResult = { folderId: operation.rootFolderId,
    fileCount: operation.artifacts.length, sourceCommitSha: operation.sourceCommitSha,
    alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actor,
    action: "skill.import", targetType: "folder", targetId: operation.rootFolderId,
    payloadHash, resultJson: result });
  return result;
}

export async function commitSkillImport(prepared: PreparedSkillImport): Promise<SkillImportResult> {
  return withRetry(async () => {
      return await prisma.$transaction((tx) => commitSkillImportInTransaction(prepared, tx),
        { timeout: 120_000, maxWait: 10_000 });
    }, "The skill import could not commit");
}
