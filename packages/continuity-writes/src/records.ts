import { ExtractedBatch, bumpOrQueue, bumpScope, recordAudit } from "./core/audit.js";
import { connectorDeletionFingerprint } from "./core/claim-origin.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash, stableStringify } from "./core/hash.js";
import { lockRecord, lockRecordRow, lockKeys } from "./core/locks.js";
import { Principal, Scope, actorId, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { queueVectorIndex } from "./vector-outbox.js";
import { CommitResult } from "./facts.js";
import { continuityNow } from "./clock.js";
import { DecisionWrite, DecisionWriteSchema, TaskWrite, TaskWriteSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";

export type DecisionInput = DecisionWrite & { scope: Scope };

export type TaskInput = TaskWrite & { scope: Scope };

export type RecordInput = DecisionInput | TaskInput;

export type RecordKind = "decision" | "task";

export type PreparedRecord = {
  kind: RecordKind; input: RecordInput; principal: Principal; operationKey: string;
  payloadHash: string; observedHash: string | null; observedRevision: number | null;
  observedScope: Scope | null; embedding?: string; auditEventType?: string;
  auditPayload?: Record<string, unknown>;
  useReceipt?: boolean;
};

export async function prepareRecord(kind: RecordKind, raw: RecordInput, principal: Principal): Promise<PreparedRecord> {
  const input = (kind === "decision" ? DecisionWriteSchema.parse(raw) : TaskWriteSchema.parse(raw)) as RecordInput;
  if (!input.scope?.scopeId) throw new ContinuityWriteError("INVALID_SCOPE", "A record scope is required");
  const row = kind === "decision"
    ? await prisma.decision.findUnique({ where: { tenantId_id: { tenantId: input.tenantId, id: input.id } } })
    : await prisma.task.findUnique({ where: { tenantId_id: { tenantId: input.tenantId, id: input.id } } });
  const actor = actorId(principal);
  const legacyTaskHash = createHash("sha256")
    .update(stableStringify({ actorId: actor, task: input })).digest("hex");
  const operationKey = input.operationId
    ? kind === "task"
      ? createHash("sha256").update(stableStringify({ actorId: actor, operationId: input.operationId })).digest("hex")
      : hash([kind, actor, input.tenantId, input.operationId])
    : randomUUID();
  return { kind, input, principal, operationKey,
    payloadHash: kind === "task" ? legacyTaskHash : hash([kind, actor, input]),
    observedHash: row ? hash(row) : null, observedRevision: row?.revision ?? null,
    observedScope: row ? scopeOf(row) : null,
    useReceipt: Boolean(input.operationId) };
}

export async function prepareTaskStatusUpdate(input: { tenantId: string; taskId: string;
  status: TaskInput["status"]; expectedRevision: number; operationId: string;
  principal: Principal }): Promise<PreparedRecord> {
  const row = await prisma.task.findUnique({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.taskId } } });
  if (!row) throw new ContinuityWriteError("VERSION_CONFLICT", "The task is unavailable");
  const task: TaskInput = {
    id: input.taskId, tenantId: input.tenantId, title: row.title,
    status: input.status, expectedRevision: input.expectedRevision,
    operationId: input.operationId,
    assigneeId: row.assigneeId ?? undefined,
    dueAt: row.dueAt?.toISOString(), sourceRef: row.sourceRef ?? undefined,
    storedBy: row.storedBy ?? undefined, sessionRef: row.sessionRef ?? undefined,
    scope: { scopeType: row.scopeType as "individual" | "org", scopeId: row.scopeId,
      ...(row.projectId ? { projectId: row.projectId } : {}) },
  };
  const prepared = await prepareRecord("task", task, input.principal);
  prepared.payloadHash = createHash("sha256").update(stableStringify({
    actorId: actorId(input.principal), task: {
      id: input.taskId, tenantId: input.tenantId, title: "",
      status: input.status, expectedRevision: input.expectedRevision,
      operationId: input.operationId,
    },
  })).digest("hex");
  prepared.auditEventType = "knowledge.task_status_changed";
  prepared.auditPayload = {
    id: input.taskId, title: row.title,
    summary: `${row.title}: ${row.status} → ${input.status}`,
    fromStatus: row.status, toStatus: input.status,
    fromRevision: row.revision, toRevision: row.revision + 1,
  };
  return prepared;
}

export async function nextTaskRevision(tx: Prisma.TransactionClient, tenantId: string, taskId: string): Promise<number> {
  const rows = await tx.taskRevision.findMany({ where: { tenantId, taskId },
    select: { captureSeq: true, taskRevision: true } });
  return Math.max(0, ...rows.flatMap((row) => [row.captureSeq, row.taskRevision ?? 0])) + 1;
}

export async function commitRecordInTransaction(tx: Prisma.TransactionClient, prepared: PreparedRecord,
  batch?: ExtractedBatch): Promise<CommitResult> {
  const { kind, principal, operationKey } = prepared;
  let { input } = prepared;
  const auditOperationKey = batch?.operationKey ?? operationKey;
  const { tenantId, id } = input;
  await authorizeScope(tx, principal, tenantId, input.scope, prepared.observedScope);
  await lockRecord(tx, prepared);
  const receipt = prepared.useReceipt === false ? null : await tx.continuityOperation.findUnique({ where: {
    tenantId_operationKey: { tenantId, operationKey }
  } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, kind === "task"
      ? "IDEMPOTENCY_CONFLICT: Task operationId was reused with different content"
      : "The operation key belongs to another payload");
  }
  await lockRecordRow(tx, kind, tenantId, id);
  const row = kind === "decision"
    ? await tx.decision.findUnique({ where: { tenantId_id: { tenantId, id } } })
    : await tx.task.findUnique({ where: { tenantId_id: { tenantId, id } } });
  if ((row?.revision ?? null) !== prepared.observedRevision) {
    throw new ContinuityWriteError("VERSION_CONFLICT", `VERSION_CONFLICT: ${kind === "task" ? "Task" : "Decision"} changed since preparation`);
  }
  if (row?.sourceRef && input.sourceRef === undefined) input = { ...input, sourceRef: row.sourceRef };
  if ((row ? hash(row) : null) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The record changed after preparation");
  }
  if (row && input.expectedRevision === undefined && prepared.useReceipt === false
    && equalScope(scopeOf(row), input.scope)) {
    const unchanged = kind === "decision"
      ? row.title === (input as DecisionInput).title
        && (row as Awaited<ReturnType<typeof tx.decision.findUnique>>)?.rationale === ((input as DecisionInput).rationale ?? null)
        && (row as Awaited<ReturnType<typeof tx.decision.findUnique>>)?.ownerId === ((input as DecisionInput).ownerId ?? null)
        && row.status === (input as DecisionInput).status
        && row.sourceRef === ((input as DecisionInput).sourceRef ?? null)
        && row.sessionRef === ((input as DecisionInput).sessionRef ?? null)
      : row.title === (input as TaskInput).title
        && (row as Awaited<ReturnType<typeof tx.task.findUnique>>)?.assigneeId === ((input as TaskInput).assigneeId ?? null)
        && row.status === (input as TaskInput).status
        && (row as Awaited<ReturnType<typeof tx.task.findUnique>>)?.dueAt?.getTime()
          === ((input as TaskInput).dueAt ? new Date((input as TaskInput).dueAt!).getTime() : undefined)
        && row.sourceRef === ((input as TaskInput).sourceRef ?? null)
        && row.sessionRef === ((input as TaskInput).sessionRef ?? null);
    if (unchanged) return { id, revision: row.revision, changed: false, alreadyApplied: false };
  }
  if (row && input.expectedRevision === undefined) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "VERSION_CONFLICT: expectedRevision is required to update an existing record");
  }
  if (row && row.revision !== input.expectedRevision) {
    throw new ContinuityWriteError("VERSION_CONFLICT", `VERSION_CONFLICT: ${kind === "task" ? "Task" : "Decision"} changed since revision ${input.expectedRevision}`);
  }
  if (!row && input.expectedRevision != null && input.expectedRevision !== 0) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The record does not have that revision");
  }
  if (row && !equalScope(scopeOf(row), input.scope)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "A record scope can change only through transfer");
  }
  const actor = actorId(principal);
  if (row && principal.kind === "connection" && row.storedBy !== actor) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "A human or another connection owns the record");
  }
  let changed = true;
  let revision = row?.revision ?? 0;
  let status: string;
  if (kind === "decision") {
    const decision = input as DecisionInput;
    const prior = row as Awaited<ReturnType<typeof tx.decision.findUnique>>;
    const values = { title: decision.title, rationale: decision.rationale ?? null,
      ownerId: decision.ownerId ?? null, status: decision.status,
      sourceRef: decision.sourceRef ?? null, projectId: decision.scope.projectId ?? null,
      scopeType: decision.scope.scopeType, scopeId: decision.scope.scopeId,
      storedBy: actor, sessionRef: decision.sessionRef ?? null };
    changed = !prior || Object.entries(values).some(([key, value]) =>
      key !== "storedBy" && (prior as Record<string, unknown>)[key] !== value);
    if (changed) {
      const saved = prior
        ? await tx.decision.update({ where: { tenantId_id: { tenantId, id } }, data: values })
        : await tx.decision.create({ data: { id, tenantId, createdAt: continuityNow(), ...values } });
      revision = saved.revision;
    }
    status = decision.status;
  } else {
    const task = input as TaskInput;
    const prior = row as Awaited<ReturnType<typeof tx.task.findUnique>>;
    const values = { title: task.title, assigneeId: task.assigneeId ?? null,
      status: task.status, dueAt: task.dueAt ? new Date(task.dueAt) : null,
      sourceRef: task.sourceRef ?? null, projectId: task.scope.projectId ?? null,
      scopeType: task.scope.scopeType, scopeId: task.scope.scopeId,
      storedBy: actor, sessionRef: task.sessionRef ?? null };
    changed = !prior || Object.entries(values).some(([key, value]) => {
      if (key === "storedBy") return false;
      const old = (prior as Record<string, unknown>)[key];
      return old instanceof Date && value instanceof Date ? old.getTime() !== value.getTime() : old !== value;
    });
    if (changed) {
      revision = prior ? prior.revision + 1 : await nextTaskRevision(tx, tenantId, id);
      if (prior) await tx.task.update({ where: { tenantId_id: { tenantId, id } },
        data: { ...values, revision, updatedAt: continuityNow() } });
      else await tx.task.create({ data: { id, tenantId, ...values, revision,
        createdAt: continuityNow(), updatedAt: continuityNow() } });
      await tx.commitment.upsert({ where: { tenantId_id: { tenantId, id } },
        create: { id, tenantId, scopeType: task.scope.scopeType, scopeId: task.scope.scopeId,
          projectId: task.scope.projectId ?? null, title: task.title, status: task.status,
          ownerId: task.assigneeId ?? null, dueAt: task.dueAt ? new Date(task.dueAt) : null,
          metadataJson: { taskId: id }, createdAt: continuityNow(), updatedAt: continuityNow() },
        update: { scopeType: task.scope.scopeType, scopeId: task.scope.scopeId,
          projectId: task.scope.projectId ?? null, title: task.title, status: task.status,
          ownerId: task.assigneeId ?? null, dueAt: task.dueAt ? new Date(task.dueAt) : null,
          metadataJson: { taskId: id }, updatedAt: continuityNow() } });
    }
    status = task.status;
  }
  if (changed) {
    if (kind === "decision") {
      await tx.decisionRevision.update({ where: { tenantId_decisionId_revision: {
        tenantId, decisionId: id, revision } }, data: { capturedAt: continuityNow() } });
    } else {
      const latest = await tx.taskRevision.findFirstOrThrow({ where: { tenantId, taskId: id },
        orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
      await tx.taskRevision.update({ where: { tenantId_taskId_captureSeq: {
        tenantId, taskId: id, captureSeq: latest.captureSeq } }, data: { capturedAt: continuityNow() } });
    }
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } });
    if (status !== "archived") {
      await queueVectorIndex(tx, { tenantId, kind, id, revision });
    }
    const eventType = prepared.auditEventType ?? `knowledge.${kind}_${row ? "updated" : "created"}`;
    const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: kind, recordId: id,
      scope: input.scope, eventType, actorId: actor,
      payload: prepared.auditPayload ?? { id, title: (input as DecisionInput | TaskInput).title } });
    if (kind === "task") await tx.commitment.update({ where: { tenantId_id: { tenantId, id } },
      data: { sourceEventId: eventId } });
    await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope: input.scope,
      eventId, eventType, actorId: actor, recordType: kind, recordId: id }, batch);
  }
  const result: CommitResult = { id, revision, changed, alreadyApplied: false };
  if (prepared.useReceipt !== false) await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: principal.kind, principalId: actor, action: `${kind}.upsert`,
    targetType: kind, targetId: id, payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitRecord(prepared: PreparedRecord, tx?: Prisma.TransactionClient,
  batch?: ExtractedBatch): Promise<CommitResult> {
  if (tx) return commitRecordInTransaction(tx, prepared, batch);
  return withRetry(async () => {
      return await prisma.$transaction((tx) => commitRecordInTransaction(tx, prepared),
        { timeout: prepared.kind === "task" ? 5_000 : 30_000, maxWait: 10_000 });
    }, "The record write could not commit");
}

export async function writeDecisionForPrincipal(input: DecisionInput, principal: Principal): Promise<CommitResult> {
  return commitRecord(await prepareRecord("decision", input, principal));
}

export async function writeTaskForPrincipal(input: TaskInput, principal: Principal): Promise<CommitResult> {
  return commitRecord(await prepareRecord("task", input, principal));
}

export type RecordLifecycleOperation = {
  kind: "decision.archive" | "decision.restore" | "task.archive" | "task.restore";
  tenantId: string;
  recordId: string;
  expectedRevision: number;
  operationKey: string;
  principal: Principal;
};

export type PreparedRecordLifecycle = {
  operation: RecordLifecycleOperation;
  scope: Scope;
  observedHash: string;
  payloadHash: string;
};

export async function prepareRecordLifecycle(
  operation: RecordLifecycleOperation
): Promise<PreparedRecordLifecycle> {
  if (!operation.operationKey || operation.operationKey.length > 255
    || !operation.recordId || !Number.isInteger(operation.expectedRevision)
    || operation.expectedRevision < 0) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A record id, revision and bounded operation key are required");
  }
  const kind = operation.kind.startsWith("decision.") ? "decision" : "task";
  const row = kind === "decision"
    ? await prisma.decision.findUnique({ where: { tenantId_id: {
      tenantId: operation.tenantId, id: operation.recordId } } })
    : await prisma.task.findUnique({ where: { tenantId_id: {
      tenantId: operation.tenantId, id: operation.recordId } } });
  if (!row) throw new ContinuityWriteError("VERSION_CONFLICT", "The record is unavailable");
  if (row.revision !== operation.expectedRevision) {
    const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId: operation.tenantId, operationKey: operation.operationKey } },
      select: { operationKey: true } });
    if (!receipt) throw new ContinuityWriteError("VERSION_CONFLICT", "The record revision is stale");
  }
  return { operation, scope: scopeOf(row), observedHash: hash(row),
    payloadHash: hash(operation) };
}

export async function commitRecordLifecycleInTransaction(
  prepared: PreparedRecordLifecycle, tx: Prisma.TransactionClient
): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { tenantId, recordId, operationKey, principal } = operation;
  const kind = operation.kind.startsWith("decision.") ? "decision" : "task";
  await authorizeScope(tx, principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`${kind}:id:${recordId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another record command");
  }
  await lockRecordRow(tx, kind, tenantId, recordId);
  const row = kind === "decision"
    ? await tx.decision.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } })
    : await tx.task.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } });
  if (!row || hash(row) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The record changed after preparation");
  }
  if (row.revision !== operation.expectedRevision) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The record revision is stale");
  }
  const actor = actorId(principal);
  if (principal.kind === "connection" && row.storedBy !== actor) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "A human or another connection owns the record");
  }
  const archiving = operation.kind.endsWith(".archive");
  const changed = archiving ? row.status !== "archived" : row.status === "archived";
  let revision = row.revision;
  if (changed) {
    const toStatus = archiving ? "archived" : row.archivedFromStatus ?? "open";
    const data = { status: toStatus,
      archivedFromStatus: archiving ? row.status : null,
      storedBy: row.storedBy?.startsWith("connection:") ? actor : row.storedBy };
    if (kind === "decision") {
      const saved = await tx.decision.update({ where: { tenantId_id: { tenantId, id: recordId } },
        data });
      revision = saved.revision;
      await tx.decisionRevision.update({ where: { tenantId_decisionId_revision: {
        tenantId, decisionId: recordId, revision } }, data: { capturedAt: continuityNow() } });
    } else {
      revision = row.revision + 1;
      await tx.task.update({ where: { tenantId_id: { tenantId, id: recordId } },
        data: { ...data, revision, updatedAt: continuityNow() } });
      await tx.commitment.updateMany({ where: { tenantId, id: recordId },
        data: { status: toStatus, updatedAt: continuityNow() } });
      const latest = await tx.taskRevision.findFirstOrThrow({ where: { tenantId, taskId: recordId },
        orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
      await tx.taskRevision.update({ where: { tenantId_taskId_captureSeq: {
        tenantId, taskId: recordId, captureSeq: latest.captureSeq } },
        data: { capturedAt: continuityNow() } });
    }
    if (archiving) {
      await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: `${kind}s`, sourceId: recordId } });
    } else {
      await queueVectorIndex(tx, { tenantId, kind, id: recordId, revision });
    }
    const eventType = `knowledge.${kind}_${archiving ? "archived" : "restored"}`;
    const eventId = await recordAudit(tx, { tenantId, operationKey, recordType: kind,
      recordId, scope, eventType, actorId: actor,
      payload: { id: recordId, title: row.title, fromStatus: row.status, toStatus,
        fromRevision: row.revision, toRevision: revision } });
    if (kind === "task") await tx.commitment.updateMany({ where: { tenantId, id: recordId },
      data: { sourceEventId: eventId } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: kind, recordId });
  }
  const result: CommitResult = { id: recordId, revision, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: principal.kind, principalId: actor,
    action: operation.kind, targetType: kind, targetId: recordId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitRecordLifecycle(
  prepared: PreparedRecordLifecycle, tx?: Prisma.TransactionClient
): Promise<CommitResult> {
  if (tx) return commitRecordLifecycleInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitRecordLifecycleInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The record lifecycle write could not commit");
}

export type RecordDeleteOperation = {
  kind: "decision" | "task" | "convention";
  tenantId: string;
  recordId: string;
  expectedRevision?: number;
  operationKey: string;
  principal: Principal;
};

export type PreparedRecordDelete = {
  operation: RecordDeleteOperation;
  scope: Scope;
  observedHash: string | null;
  payloadHash: string;
};

export async function setRecordDeleteCapturedAt(tx: Prisma.TransactionClient,
  kind: "decision" | "task" | "convention", tenantId: string, recordId: string): Promise<void> {
  if (kind === "decision") {
    const latest = await tx.decisionRevision.findFirstOrThrow({ where: { tenantId,
      decisionId: recordId }, orderBy: { revision: "desc" }, select: { revision: true } });
    await tx.decisionRevision.update({ where: { tenantId_decisionId_revision: {
      tenantId, decisionId: recordId, revision: latest.revision } },
    data: { capturedAt: continuityNow() } });
  } else if (kind === "task") {
    const latest = await tx.taskRevision.findFirstOrThrow({ where: { tenantId,
      taskId: recordId }, orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
    await tx.taskRevision.update({ where: { tenantId_taskId_captureSeq: {
      tenantId, taskId: recordId, captureSeq: latest.captureSeq } },
    data: { capturedAt: continuityNow() } });
  } else {
    const latest = await tx.conventionRevision.findFirstOrThrow({ where: { tenantId,
      conventionId: recordId }, orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
    await tx.conventionRevision.update({ where: { tenantId_conventionId_captureSeq: {
      tenantId, conventionId: recordId, captureSeq: latest.captureSeq } },
    data: { capturedAt: continuityNow() } });
  }
}

export async function prepareRecordDelete(
  operation: RecordDeleteOperation
): Promise<PreparedRecordDelete> {
  if (!operation.operationKey || operation.operationKey.length > 255 || !operation.recordId
    || (operation.kind !== "convention" && (!Number.isInteger(operation.expectedRevision)
      || operation.expectedRevision! < 0))) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A record id, revision and bounded operation key are required");
  }
  const { kind, tenantId, recordId, operationKey } = operation;
  const row = kind === "decision"
    ? await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } })
    : kind === "task"
      ? await prisma.task.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } })
      : await prisma.convention.findUnique({ where: { id: recordId } });
  const current = row?.tenantId === tenantId ? row : null;
  const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } }, select: { targetType: true, targetId: true } });
  if (receipt && (receipt.targetType !== kind || receipt.targetId !== recordId)) {
    throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another record");
  }
  if (!current && !receipt) throw new ContinuityWriteError("VERSION_CONFLICT", "The record is unavailable");
  if (current && "revision" in current && current.revision !== operation.expectedRevision && !receipt) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The record revision is stale");
  }
  const history = current ? null : kind === "decision"
    ? await prisma.decisionRevision.findFirst({ where: { tenantId, decisionId: recordId },
      orderBy: { revision: "desc" }, select: { scopeType: true, scopeId: true, projectId: true } })
    : kind === "task"
      ? await prisma.taskRevision.findFirst({ where: { tenantId, taskId: recordId },
        orderBy: { captureSeq: "desc" }, select: { scopeType: true, scopeId: true, projectId: true } })
      : await prisma.conventionRevision.findFirst({ where: { tenantId, conventionId: recordId },
        orderBy: { captureSeq: "desc" }, select: { scopeType: true, scopeId: true, projectId: true } });
  const scope = current ? scopeOf(current) : history ? scopeOf(history) : null;
  if (!scope) throw new ContinuityWriteError("VERSION_CONFLICT", "The record scope is unavailable");
  return { operation, scope, observedHash: current ? hash(current) : null,
    payloadHash: hash(operation) };
}

export async function commitRecordDeleteInTransaction(
  prepared: PreparedRecordDelete, tx: Prisma.TransactionClient, batch?: ExtractedBatch
): Promise<CommitResult> {
  const { operation, scope } = prepared;
  const { kind, tenantId, recordId, operationKey, principal } = operation;
  const auditOperationKey = batch?.operationKey ?? operationKey;
  if (kind === "convention" && principal.kind === "connection") {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
      "A connection cannot delete a human convention");
  }
  await authorizeScope(tx, principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`${kind}:id:${recordId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another record command");
  }
  await lockRecordRow(tx, kind, tenantId, recordId);
  const row = kind === "decision"
    ? await tx.decision.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } })
    : kind === "task"
      ? await tx.task.findUnique({ where: { tenantId_id: { tenantId, id: recordId } } })
      : await tx.convention.findUnique({ where: { id: recordId } });
  if (!row || row.tenantId !== tenantId || hash(row) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The record changed after preparation");
  }
  if ("revision" in row && row.revision !== operation.expectedRevision) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The record revision is stale");
  }
  const actor = actorId(principal);
  if (principal.kind === "connection" && "storedBy" in row && row.storedBy !== actor) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "A human or another connection owns the record");
  }
  if (kind !== "convention") {
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: `${kind}s`, sourceId: recordId } });
  }
  if (kind === "decision") {
    await tx.decision.delete({ where: { tenantId_id: { tenantId, id: recordId } } });
  } else if (kind === "task") {
    await tx.task.delete({ where: { tenantId_id: { tenantId, id: recordId } } });
    await tx.commitment.deleteMany({ where: { tenantId, id: recordId } });
  } else {
    await tx.convention.delete({ where: { id: recordId } });
  }
  const revision = kind === "decision"
    ? (await tx.decisionRevision.findFirstOrThrow({ where: { tenantId, decisionId: recordId },
      orderBy: { revision: "desc" }, select: { revision: true } })).revision
    : kind === "task"
      ? (await tx.taskRevision.findFirstOrThrow({ where: { tenantId, taskId: recordId },
        orderBy: { captureSeq: "desc" }, select: { taskRevision: true } })).taskRevision ?? 0
      : (await tx.conventionRevision.findFirstOrThrow({ where: { tenantId, conventionId: recordId },
        orderBy: { captureSeq: "desc" }, select: { captureSeq: true } })).captureSeq;
  await setRecordDeleteCapturedAt(tx, kind, tenantId, recordId);
  const fingerprint = kind === "convention" ? null
    : await connectorDeletionFingerprint(tx, kind, tenantId, recordId);
  const eventType = `knowledge.${kind}_deleted`;
  const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: kind,
    recordId, scope, eventType, actorId: actor,
    payload: { id: recordId, summary: `${kind} deleted`,
      ...(fingerprint ? { sourceClaimFingerprint: fingerprint } : {}) } });
  await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope, eventId, eventType,
    actorId: actor, recordType: kind, recordId }, batch);
  const result: CommitResult = { id: recordId, revision, changed: true, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: principal.kind, principalId: actor,
    action: `${kind}.delete`, targetType: kind, targetId: recordId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitRecordDelete(
  prepared: PreparedRecordDelete, tx?: Prisma.TransactionClient, batch?: ExtractedBatch
): Promise<CommitResult> {
  if (tx) return commitRecordDeleteInTransaction(prepared, tx, batch);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitRecordDeleteInTransaction(prepared, inner, batch),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The record delete could not commit");
}
