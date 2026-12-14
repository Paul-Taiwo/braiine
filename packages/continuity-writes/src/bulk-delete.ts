import { PreparedArtifactDelete, commitArtifactDelete, prepareArtifactDelete } from "./artifacts.js";
import { flushExtractedBatch } from "./connector.js";
import { ExtractedBatch } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { WriteLockKey, factLockKeys, lockPreparedKeys } from "./core/locks.js";
import { Principal, Scope, actorId, authorizeScope } from "./core/principals.js";
import { writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { PreparedFact, commit, prepare } from "./facts.js";
import { PreparedFolderDelete, commitFolderDelete, prepareFolderDelete } from "./folders.js";
import { PreparedRecordDelete, commitRecordDelete, prepareRecordDelete } from "./records.js";
import { continuityNow } from "./clock.js";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";

export type BulkDeleteItem = { tenantId?: string } & (
  | { kind: "fact" | "decision" | "task" | "convention";
      id: string; expectedRevision?: number }
  | { kind: "artifact"; id: string; artifactType: string }
  | { kind: "folder"; id: string });

function ownsRow(item: BulkDeleteItem, row: { tenantId: string; id: string }): boolean {
  return row.id === item.id && (item.tenantId === undefined || row.tenantId === item.tenantId);
}

export type BulkDeleteScope = Scope & { tenantId: string };

export type BulkDeleteTarget =
  | { kind: "fact"; tenantId: string; id: string; prepared: PreparedFact; scope: Scope }
  | { kind: "decision" | "task" | "convention"; tenantId: string; id: string;
      prepared: PreparedRecordDelete; scope: Scope }
  | { kind: "artifact"; tenantId: string; id: string;
      prepared: PreparedArtifactDelete; scope: Scope }
  | { kind: "folder"; tenantId: string; id: string;
      prepared: PreparedFolderDelete; scope: Scope };

export type PreparedBulkDelete = {
  operationKey: string;
  principal: Principal;
  tenantIds: string[];
  items: BulkDeleteItem[];
  payloadHash: string;
  targets: BulkDeleteTarget[];
};

export type BulkDeleteReceipt = { deleted: number; scopes: BulkDeleteScope[] };

export function readBulkDeleteReceipt(value: Prisma.JsonValue): BulkDeleteReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || typeof value.deleted !== "number" || !Array.isArray(value.scopes)) {
    throw new ContinuityWriteError("INVALID_RECEIPT", "The bulk delete receipt is invalid");
  }
  const scopes = value.scopes.map((scope) => {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)
      || typeof scope.tenantId !== "string" || typeof scope.scopeType !== "string"
      || typeof scope.scopeId !== "string") {
      throw new ContinuityWriteError("INVALID_RECEIPT", "The bulk delete receipt scope is invalid");
    }
    return { tenantId: scope.tenantId, scopeType: scope.scopeType as Scope["scopeType"],
      scopeId: scope.scopeId, projectId: typeof scope.projectId === "string" ? scope.projectId : null };
  });
  return { deleted: value.deleted, scopes };
}

export function uniqueBulkScopes(targets: BulkDeleteTarget[]): BulkDeleteScope[] {
  const scopes = new Map<string, BulkDeleteScope>();
  for (const target of targets) {
    const scope = { tenantId: target.tenantId, ...target.scope };
    scopes.set(`${scope.tenantId}:${scope.scopeType}:${scope.scopeId}`, scope);
  }
  return [...scopes.values()].sort((left, right) =>
    `${left.tenantId}:${left.scopeType}:${left.scopeId}`.localeCompare(
      `${right.tenantId}:${right.scopeType}:${right.scopeId}`));
}

export async function prepareBulkDelete(input: {
  operationKey: string; principal: Principal; tenantIds: string[]; items: BulkDeleteItem[];
}): Promise<PreparedBulkDelete> {
  const tenantIds = [...new Set(input.tenantIds)].sort();
  if (!input.operationKey || input.operationKey.length > 255 || tenantIds.length === 0
    || input.principal.kind === "connection") {
    throw new ContinuityWriteError("INVALID_OPERATION", "A user, tenant and bounded operation key are required");
  }
  const items = [...input.items].sort((left, right) =>
    `${left.kind}:${left.id}:${left.tenantId ?? ""}`.localeCompare(`${right.kind}:${right.id}:${right.tenantId ?? ""}`));
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.kind}:${item.id}:${item.tenantId ?? ""}`;
    if (!item.id || seen.has(key)
      || (item.tenantId !== undefined && !tenantIds.includes(item.tenantId))
      || !["fact", "decision", "task", "convention", "artifact", "folder"].includes(item.kind)
      || (item.kind === "artifact" && !["skill", "doc", "data", "template", "persona"]
        .includes(item.artifactType))
      || (item.kind !== "convention" && item.kind !== "artifact" && item.kind !== "folder"
        && (!Number.isInteger(item.expectedRevision)
        || item.expectedRevision! < 0))) {
      throw new ContinuityWriteError("INVALID_OPERATION", "Bulk delete targets need distinct ids and observed revisions");
    }
    seen.add(key);
  }
  const payloadHash = hash([input.operationKey, actorId(input.principal), tenantIds, items]);
  const receipts = await prisma.continuityOperation.findMany({ where: {
    tenantId: { in: tenantIds }, operationKey: input.operationKey } });
  if (receipts.length > 0) {
    if (receipts.some((receipt) => receipt.action !== "bulk.delete"
      || receipt.payloadHash !== payloadHash)) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The bulk operation key belongs to another request");
    }
    if (receipts.length !== tenantIds.length) {
      throw new ContinuityWriteError("STALE_PREPARE", "The bulk delete receipt is incomplete");
    }
    return { operationKey: input.operationKey, principal: input.principal, tenantIds,
      items, payloadHash, targets: [] };
  }
  const ids = (kind: BulkDeleteItem["kind"]) => items.filter((item) => item.kind === kind).map((item) => item.id);
  const [facts, decisions, tasks, conventions, artifacts, folders] = await Promise.all([
    prisma.fact.findMany({ where: { tenantId: { in: tenantIds }, id: { in: ids("fact") } } }),
    prisma.decision.findMany({ where: { tenantId: { in: tenantIds }, id: { in: ids("decision") } } }),
    prisma.task.findMany({ where: { tenantId: { in: tenantIds }, id: { in: ids("task") } } }),
    prisma.convention.findMany({ where: { tenantId: { in: tenantIds }, id: { in: ids("convention") } } }),
    prisma.artifact.findMany({ where: { tenantId: { in: tenantIds }, id: { in: ids("artifact") } } }),
    prisma.knowledgeFolder.findMany({ where: {
      tenantId: { in: tenantIds }, id: { in: ids("folder") },
    } }),
  ]);
  const preparedFolders: Array<Extract<BulkDeleteTarget, { kind: "folder" }>> = [];
  for (const folder of folders) {
    if (!items.some((item) => item.kind === "folder" && ownsRow(item, folder))) continue;
    if (folder.scopeType === "individual" && folder.scopeId !== actorId(input.principal)) continue;
    const operationKey = `bulk-child:${hash([input.operationKey, folder.tenantId, "folder", folder.id])}`;
    const prepared = await prepareFolderDelete({ tenantId: folder.tenantId,
      folderId: folder.id, operationKey, principal: input.principal });
    preparedFolders.push({ kind: "folder", tenantId: folder.tenantId,
      id: folder.id, prepared, scope: prepared.scope });
  }
  const rootFolders = preparedFolders.filter((candidate) => !preparedFolders.some((other) =>
    other.id !== candidate.id && other.tenantId === candidate.tenantId
      && other.prepared.snapshot?.folders.some((folder) => folder.id === candidate.id)));
  const coveredArtifacts = new Set(rootFolders.flatMap((folder) =>
    folder.prepared.snapshot?.artifacts.map((artifact) =>
      `${folder.tenantId}:${artifact.id}`) ?? []));
  const targets: BulkDeleteTarget[] = [];
  for (const item of items) {
    if (item.kind === "folder") {
      targets.push(...rootFolders.filter((folder) => ownsRow(item, folder)));
      continue;
    }
    if (item.kind === "artifact") {
      for (const row of artifacts.filter((artifact) => ownsRow(item, artifact)
        && artifact.artifactType === item.artifactType)) {
        if (row.scopeType === "individual" && row.scopeId !== actorId(input.principal)) continue;
        if (coveredArtifacts.has(`${row.tenantId}:${row.id}`)) continue;
        const operationKey = `bulk-child:${hash([input.operationKey, row.tenantId, item.kind, item.id])}`;
        const prepared = await prepareArtifactDelete({ tenantId: row.tenantId,
          artifactId: item.id, operationKey, principal: input.principal });
        targets.push({ kind: "artifact", tenantId: row.tenantId, id: item.id,
          prepared, scope: prepared.scope });
      }
      continue;
    }
    const rows = item.kind === "fact" ? facts.filter((row) => ownsRow(item, row))
      : item.kind === "decision" ? decisions.filter((row) => ownsRow(item, row))
        : item.kind === "task" ? tasks.filter((row) => ownsRow(item, row))
          : conventions.filter((row) => ownsRow(item, row));
    for (const row of rows) {
      if (row.scopeType === "individual" && row.scopeId !== actorId(input.principal)) continue;
      const operationKey = `bulk-child:${hash([input.operationKey, row.tenantId, item.kind, item.id])}`;
      if (item.kind === "fact") {
        const prepared = await prepare({ kind: "fact.delete", tenantId: row.tenantId,
          factId: item.id, expectedRevision: item.expectedRevision!, operationKey,
          principal: input.principal });
        if (!prepared.observedScope) {
          throw new ContinuityWriteError("STALE_PREPARE", "The fact scope is unavailable");
        }
        targets.push({ kind: "fact", tenantId: row.tenantId, id: item.id,
          prepared, scope: prepared.observedScope });
      } else {
        const prepared = await prepareRecordDelete({ kind: item.kind, tenantId: row.tenantId,
          recordId: item.id, expectedRevision: item.expectedRevision, operationKey,
          principal: input.principal });
        targets.push({ kind: item.kind, tenantId: row.tenantId, id: item.id,
          prepared, scope: prepared.scope });
      }
    }
  }
  for (const item of items) {
    const found = item.kind === "folder"
      ? preparedFolders.some((folder) => ownsRow(item, folder))
      : item.kind === "artifact"
        ? targets.some((target) => target.kind === "artifact" && ownsRow(item, target))
          || [...coveredArtifacts].some((key) => item.tenantId === undefined
            ? key.endsWith(`:${item.id}`) : key === `${item.tenantId}:${item.id}`)
        : targets.some((target) => target.kind === item.kind && ownsRow(item, target));
    if (!found) {
      throw new ContinuityWriteError("VERSION_CONFLICT", "A selected item is unavailable or unreadable");
    }
  }
  return { operationKey: input.operationKey, principal: input.principal, tenantIds,
    items, payloadHash, targets };
}

export async function commitBulkDeleteInTransaction(prepared: PreparedBulkDelete,
  tx: Prisma.TransactionClient): Promise<{ deleted: number; alreadyApplied: boolean }> {
  const { principal, tenantIds, operationKey, payloadHash } = prepared;
  for (const tenantId of tenantIds) {
    await authorizeScope(tx, principal, tenantId,
      { scopeType: "individual", scopeId: actorId(principal) }, null);
  }
  for (const scope of uniqueBulkScopes(prepared.targets)) {
    await authorizeScope(tx, principal, scope.tenantId, scope, null);
  }
  await lockPreparedKeys(tx, tenantIds.map((tenantId) => ({
    namespace: "continuity", tenantId, key: `operation:${operationKey}`
  })));
  const receipts = await tx.continuityOperation.findMany({ where: {
    tenantId: { in: tenantIds }, operationKey } });
  if (receipts.length > 0) {
    if (receipts.some((receipt) => receipt.action !== "bulk.delete"
      || receipt.payloadHash !== payloadHash)) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The bulk operation key belongs to another request");
    }
    if (receipts.length !== tenantIds.length) {
      throw new ContinuityWriteError("STALE_PREPARE", "The bulk delete receipt is incomplete");
    }
    const saved = readBulkDeleteReceipt(receipts[0]!.resultJson);
    for (const scope of saved.scopes) {
      await authorizeScope(tx, principal, scope.tenantId, scope, null);
    }
    return { deleted: saved.deleted, alreadyApplied: true };
  }
  const locks: WriteLockKey[] = [];
  for (const target of prepared.targets) {
    const add = (namespace: WriteLockKey["namespace"], key: string) => {
      locks.push({ namespace, tenantId: target.tenantId, key });
    };
    if (target.kind === "fact") {
      for (const key of factLockKeys(target.prepared)) add("continuity", key);
    } else if (target.kind === "folder") {
      add("continuity", `folder:id:${target.id}`);
      add("continuity", `operation:${target.prepared.operation.operationKey}`);
      for (const folder of target.prepared.snapshot?.folders ?? []) {
        add("continuity", `folder:id:${folder.id}`);
      }
      for (const artifact of target.prepared.artifacts) {
        add("continuity", `artifact:id:${artifact.operation.artifactId}`);
        add("continuity", `operation:${artifact.operation.operationKey}`);
      }
    } else {
      add("continuity", `${target.kind}:id:${target.id}`);
      add("continuity", `operation:${target.prepared.operation.operationKey}`);
    }
  }
  await lockPreparedKeys(tx, locks);
  const batch: ExtractedBatch = { operationKey, bumps: [],
    deletingFactIds: new Set(prepared.targets.filter((target) => target.kind === "fact")
      .map((target) => `${target.tenantId}:${target.id}`)) };
  let deleted = 0;
  for (const target of [...prepared.targets].sort((left, right) =>
    `${left.kind}:${left.tenantId}:${left.id}`.localeCompare(
      `${right.kind}:${right.tenantId}:${right.id}`))) {
    const result = target.kind === "fact"
      ? await commit(target.prepared, { tx, batch })
      : target.kind === "artifact"
        ? await commitArtifactDelete(target.prepared, tx, batch)
        : target.kind === "folder"
          ? await commitFolderDelete(target.prepared, tx, batch)
        : await commitRecordDelete(target.prepared, tx, batch);
    if (result.alreadyApplied) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "A bulk child receipt exists without its batch receipt");
    }
    if (result.changed) deleted += 1;
  }
  await flushExtractedBatch(tx, batch);
  const saved: BulkDeleteReceipt = { deleted, scopes: uniqueBulkScopes(prepared.targets) };
  for (const tenantId of tenantIds) {
    await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
      principalType: principal.kind, principalId: actorId(principal),
      action: "bulk.delete", targetType: "bulk", targetId: hash(prepared.items),
      payloadHash, resultJson: saved });
  }
  return { deleted, alreadyApplied: false };
}

export async function commitBulkDelete(prepared: PreparedBulkDelete,
  tx?: Prisma.TransactionClient): Promise<{ deleted: number; alreadyApplied: boolean }> {
  if (tx) return commitBulkDeleteInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitBulkDeleteInTransaction(prepared, inner),
        { timeout: 60_000, maxWait: 10_000 });
    }, "The bulk delete could not commit");
}
