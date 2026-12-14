import { lockKeys } from "./core/locks.js";
import { ExtractedBatch, bumpOrQueue, bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { Principal, Scope, actorId, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { CommitResult } from "./facts.js";
import { continuityNow } from "./clock.js";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { tagContinuityTransaction } from "./core/statement-tag.js";

const STARTER_CONVENTIONS = [
  {
    key: "resume.call_first",
    value: "Call brain.resume_state at the start of each session to load open commitments and continuity context",
    category: "workflow"
  },
  {
    key: "handoff.always_store",
    value: "Call brain.handoff_state before ending a session with incomplete work so the next agent has a structured briefing",
    category: "workflow"
  },
  {
    key: "facts.store_outcomes",
    value: "Store durable outcomes (IDs, constraints, key decisions) as facts immediately after discovering them",
    category: "storage"
  }
];

function starterConventions(tenantId: string): Prisma.ConventionCreateManyInput[] {
  return STARTER_CONVENTIONS.map((starter) => ({ id: `conv_starter_${tenantId}_${starter.key}`, tenantId,
    scopeType: "org", scopeId: tenantId, source: "system", ...starter }));
}

export async function createTenant(tx: Prisma.TransactionClient,
  data: Prisma.TenantUncheckedCreateInput): Promise<void> {
  await tagContinuityTransaction(tx);
  await tx.tenant.create({ data });
  await tx.convention.createMany({ data: starterConventions(data.id) });
}

export async function deleteTenant(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  await tagContinuityTransaction(tx);
  await tx.convention.deleteMany({ where: { tenantId,
    id: { in: starterConventions(tenantId).map((starter) => starter.id!) } } });
  await tx.tenant.delete({ where: { id: tenantId } });
}

export async function seedNeverSeededStarterConventions(): Promise<number> {
  const tenants = await prisma.tenant.findMany({ where: { conventionRevisions: { none: {
    conventionId: { startsWith: "conv_starter_" } } } }, select: { id: true } });
  for (const tenant of tenants) {
    await prisma.$transaction(async (tx) => {
      await tagContinuityTransaction(tx);
      await tx.convention.createMany({ data: starterConventions(tenant.id), skipDuplicates: true });
    });
  }
  return tenants.length;
}

export async function bootstrapConventions(tenantId: string, options: {
  afterTenantCreated?: () => void | Promise<void>;
} = {}): Promise<void> {
  if (await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } })) return;
  await prisma.$transaction(async (tx) => {
    await tagContinuityTransaction(tx);
    const inserted = await tx.$executeRaw`
      INSERT INTO tenants (id, name, created_at, trial_ends_at)
      VALUES (${tenantId}, ${tenantId}, ${continuityNow()}, ${new Date(continuityNow().getTime() + 14 * 24 * 60 * 60 * 1000)})
      ON CONFLICT (id) DO NOTHING
    `;
    if (inserted !== 1) return;
    await options.afterTenantCreated?.();
    await tx.convention.createMany({ data: starterConventions(tenantId) });
  }, { maxWait: 30_000, timeout: 60_000 });
}

export type ProjectedConventionInput = {
  id: string; tenantId: string; scope: Scope; key: string; value: string;
  category?: string | null; source?: string; operationKey: string; principal: Principal;
};

export type PreparedConvention = {
  input: ProjectedConventionInput; payloadHash: string; observedId: string | null;
  observedHash: string | null;
};

export const projectedConventionSource = "tool://brain_capture_event";

export async function nextConventionCommitOrder(tx: Prisma.TransactionClient, tenantId: string): Promise<bigint> {
  await tagContinuityTransaction(tx);
  const tenant = await tx.tenant.update({ where: { id: tenantId },
    data: { conventionWriteOrder: { increment: 1 } }, select: { conventionWriteOrder: true } });
  return tenant.conventionWriteOrder;
}

export function conventionHash(row: { id: string; key: string; value: string; category: string | null;
  archivedAt: Date | null; scopeType: string; scopeId: string; projectId: string | null;
  source: string; updatedAt: Date } | null): string | null {
  return row ? hash([row.id, row.key, row.value, row.category, row.archivedAt?.toISOString() ?? null,
    row.scopeType, row.scopeId, row.projectId, row.source, row.updatedAt.toISOString()]) : null;
}

export async function prepareProjectedConvention(input: ProjectedConventionInput): Promise<PreparedConvention> {
  if (!input.id || !input.key || !input.value) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A convention id, key and value are required");
  }
  const source = input.source ?? projectedConventionSource;
  const row = await prisma.convention.findUnique({ where: { tenantId_scopeType_scopeId_key_source: {
    tenantId: input.tenantId, scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    key: input.key, source
  } } });
  const byId = await prisma.convention.findUnique({ where: { id: input.id },
    select: { tenantId: true, scopeType: true, scopeId: true, key: true, source: true } });
  if (byId && (byId.tenantId !== input.tenantId || byId.scopeType !== input.scope.scopeType
    || byId.scopeId !== input.scope.scopeId || byId.key !== input.key || byId.source !== source)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "VERSION_CONFLICT: A convention id belongs to another scope or key");
  }
  return { input, payloadHash: hash(input), observedId: row?.id ?? null, observedHash: conventionHash(row) };
}

export async function commitProjectedConvention(prepared: PreparedConvention, tx: Prisma.TransactionClient,
  batch?: ExtractedBatch): Promise<CommitResult> {
  await tagContinuityTransaction(tx);
  const { input } = prepared;
  const { tenantId, scope, operationKey } = input;
  const auditOperationKey = batch?.operationKey ?? operationKey;
  const source = input.source ?? projectedConventionSource;
  await authorizeScope(tx, input.principal, tenantId, scope, null);
  await lockKeys(tx, tenantId, [`convention:key:${scope.scopeType}:${scope.scopeId}:${input.key}:${source}`,
    `convention:id:${prepared.observedId ?? input.id}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: { tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another convention");
  }
  const row = await tx.convention.findUnique({ where: { tenantId_scopeType_scopeId_key_source: {
    tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId, key: input.key, source
  } } });
  const byId = await tx.convention.findUnique({ where: { id: input.id },
    select: { tenantId: true, scopeType: true, scopeId: true, key: true, source: true } });
  if (byId && (byId.tenantId !== tenantId || byId.scopeType !== scope.scopeType
    || byId.scopeId !== scope.scopeId || byId.key !== input.key || byId.source !== source)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "VERSION_CONFLICT: A convention id belongs to another scope or key");
  }
  if ((row?.id ?? null) !== prepared.observedId || conventionHash(row) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The convention changed after preparation");
  }
  const existingId = row?.id ?? input.id;
  const changed = !row || row.value !== input.value || row.category !== (input.category ?? null)
    || row.archivedAt !== null;
  if (changed) {
    const commitOrder = await nextConventionCommitOrder(tx, tenantId);
    if (row) {
      await tx.convention.update({ where: { id: row.id }, data: { value: input.value,
        category: input.category ?? null, archivedAt: null, updatedAt: continuityNow(), commitOrder } });
    } else {
      await tx.convention.create({ data: { id: input.id, tenantId, scopeType: scope.scopeType,
        scopeId: scope.scopeId, projectId: scope.projectId ?? null, key: input.key,
        value: input.value, category: input.category ?? null, source,
        updatedAt: continuityNow(), commitOrder } });
    }
    const latest = await tx.conventionRevision.findFirstOrThrow({ where: { tenantId, conventionId: existingId },
      orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
    await tx.conventionRevision.update({ where: { tenantId_conventionId_captureSeq: {
      tenantId, conventionId: existingId, captureSeq: latest.captureSeq } }, data: { capturedAt: continuityNow() } });
    const actor = actorId(input.principal);
    const eventType = row ? "knowledge.convention_updated" : "knowledge.convention_created";
    const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: "convention",
      recordId: existingId, scope, eventType, actorId: actor,
      payload: { id: existingId, key: input.key, value: input.value } });
    await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope, eventId, eventType, actorId: actor,
      recordType: "convention", recordId: existingId }, batch);
  }
  const result: CommitResult = { id: existingId, revision: 0, changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: input.principal.kind, principalId: actorId(input.principal),
    action: "convention.upsert", targetType: "convention", targetId: existingId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export type ConventionLifecycleOperation = {
  kind: "convention.archive" | "convention.restore";
  tenantId: string;
  conventionId: string;
  operationKey: string;
  principal: Principal;
};

export type PreparedConventionLifecycle = {
  operation: ConventionLifecycleOperation;
  observedHash: string;
  scope: Scope;
  payloadHash: string;
};

export async function prepareConventionLifecycle(
  operation: ConventionLifecycleOperation
): Promise<PreparedConventionLifecycle> {
  if (!operation.operationKey || operation.operationKey.length > 255) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A bounded operation key is required");
  }
  const row = await prisma.convention.findUnique({ where: { id: operation.conventionId } });
  if (!row || row.tenantId !== operation.tenantId) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The convention is unavailable");
  }
  return { operation, observedHash: conventionHash(row)!,
    scope: { scopeType: row.scopeType as Scope["scopeType"], scopeId: row.scopeId,
      projectId: row.projectId }, payloadHash: hash(operation) };
}

export async function commitConventionLifecycleInTransaction(
  prepared: PreparedConventionLifecycle, tx: Prisma.TransactionClient
): Promise<CommitResult> {
  await tagContinuityTransaction(tx);
  const { operation, scope } = prepared;
  const { tenantId, conventionId, operationKey } = operation;
  if (operation.principal.kind === "connection") {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
      "A connection cannot change a human convention");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  await lockKeys(tx, tenantId, [`convention:id:${conventionId}`, `operation:${operationKey}`].sort());
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another convention command");
  }
  const row = await tx.convention.findUnique({ where: { id: conventionId } });
  if (!row || row.tenantId !== tenantId || conventionHash(row) !== prepared.observedHash) {
    throw new ContinuityWriteError("STALE_PREPARE", "The convention changed after preparation");
  }
  const changed = operation.kind === "convention.archive" ? row.archivedAt === null : row.archivedAt !== null;
  if (changed) {
    const commitOrder = await nextConventionCommitOrder(tx, tenantId);
    await tx.convention.update({ where: { id: conventionId }, data: {
      archivedAt: operation.kind === "convention.archive" ? continuityNow() : null,
      source: row.source.startsWith("source://")
        ? `web-ui:detached:${conventionId}` : row.source,
      updatedAt: continuityNow(), commitOrder
    } });
    const eventType = operation.kind === "convention.archive"
      ? "knowledge.convention_archived" : "knowledge.convention_restored";
    const actor = actorId(operation.principal);
    const eventId = await recordAudit(tx, { tenantId, operationKey, recordType: "convention",
      recordId: conventionId, scope, eventType, actorId: actor,
      payload: { id: conventionId, key: row.key } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "convention", recordId: conventionId });
  }
  const latest = await tx.conventionRevision.findFirst({ where: { tenantId, conventionId },
    orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
  if (!latest) throw new ContinuityWriteError("HISTORY_MISSING", "The convention history trigger did not run");
  const result: CommitResult = { id: conventionId, revision: latest.captureSeq,
    changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actorId(operation.principal),
    action: operation.kind, targetType: "convention", targetId: conventionId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitConventionLifecycle(
  prepared: PreparedConventionLifecycle, tx?: Prisma.TransactionClient
): Promise<CommitResult> {
  if (tx) return commitConventionLifecycleInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitConventionLifecycleInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The convention write could not commit");
}

export type ConventionWriteOperation =
  | { kind: "convention.create"; tenantId: string; conventionId: string; scope: Scope;
      key: string; value: string; operationKey: string; principal: Principal }
  | { kind: "convention.update"; tenantId: string; conventionId: string;
      key?: string; value?: string; operationKey: string; principal: Principal }
  | { kind: "convention.duplicate"; tenantId: string; conventionId: string;
      sourceConventionId: string; operationKey: string; principal: Principal };

export type PreparedConventionWrite = {
  operation: ConventionWriteOperation;
  scope: Scope;
  payloadHash: string;
  observedHash: string | null;
  observedKeyHash: string | null;
  observedKey: string;
  observedSource: string;
  sourceHash: string | null;
  sourceValue: string | null;
};

export async function prepareConventionWrite(
  operation: ConventionWriteOperation
): Promise<PreparedConventionWrite> {
  if (!operation.operationKey || operation.operationKey.length > 255
    || !operation.conventionId || ("key" in operation && operation.key === "")) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A bounded operation key, convention id and key are required");
  }
  const row = await prisma.convention.findUnique({ where: { id: operation.conventionId } });
  const receipt = operation.kind === "convention.duplicate" || operation.kind === "convention.update"
    ? await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId: operation.tenantId, operationKey: operation.operationKey } } }) : null;
  const source = operation.kind === "convention.duplicate"
    ? await prisma.convention.findUnique({ where: { id: operation.sourceConventionId } }) : null;
  if (operation.kind === "convention.update" && (!row || row.tenantId !== operation.tenantId)) {
    if (!receipt) throw new ContinuityWriteError("VERSION_CONFLICT", "The convention is unavailable");
    if (receipt.targetType !== "convention" || receipt.targetId !== operation.conventionId
      || receipt.action !== operation.kind) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another convention");
    }
    const history = await prisma.conventionRevision.findFirst({ where: {
      tenantId: operation.tenantId, conventionId: operation.conventionId },
      orderBy: { captureSeq: "desc" } });
    if (!history) throw new ContinuityWriteError("HISTORY_MISSING", "The convention history is unavailable");
    return { operation, scope: scopeOf(history), payloadHash: hash(operation),
      observedHash: null, observedKeyHash: null, observedKey: operation.key ?? history.key,
      observedSource: history.source, sourceHash: null, sourceValue: null };
  }
  if (operation.kind === "convention.duplicate"
    && ((!source && !row) || (!receipt && !source)
      || (source && source.tenantId !== operation.tenantId)
      || (row && row.tenantId !== operation.tenantId))) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The convention source or copy is unavailable");
  }
  const scope = operation.kind === "convention.create" ? operation.scope
    : operation.kind === "convention.duplicate"
      ? scopeOf((receipt && row ? row : source ?? row)!) : scopeOf(row!);
  const key = operation.kind === "convention.create" ? operation.key
    : operation.kind === "convention.duplicate"
      ? receipt && row ? row.key : source ? `${source.key} (copy)` : row!.key
      : operation.key ?? row!.key;
  const changesContent = operation.kind === "convention.update"
    && (key !== row!.key || (operation.value !== undefined && operation.value !== row!.value));
  const sourceMarker = operation.kind === "convention.create" || operation.kind === "convention.duplicate" ? "web-ui"
    : changesContent && row!.source.startsWith("source://")
      ? `web-ui:detached:${row!.id}` : row!.source;
  const byKey = await prisma.convention.findUnique({ where: { tenantId_scopeType_scopeId_key_source: {
    tenantId: operation.tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId,
    key, source: sourceMarker
  } } });
  return { operation, scope, payloadHash: hash(operation), observedHash: conventionHash(row),
    observedKeyHash: conventionHash(byKey), observedKey: key, observedSource: sourceMarker,
    sourceHash: conventionHash(source), sourceValue: source?.value ?? row?.value ?? null };
}

export async function commitConventionWriteInTransaction(
  prepared: PreparedConventionWrite, tx: Prisma.TransactionClient
): Promise<CommitResult> {
  await tagContinuityTransaction(tx);
  const { operation, scope, observedKey, observedSource } = prepared;
  const { tenantId, conventionId, operationKey } = operation;
  if (operation.principal.kind === "connection") {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
      "A connection cannot change a human convention");
  }
  await authorizeScope(tx, operation.principal, tenantId, scope, scope);
  const keys = [`convention:id:${conventionId}`, `operation:${operationKey}`,
    `convention:key:${scope.scopeType}:${scope.scopeId}:${observedKey}:${observedSource}`];
  if (operation.kind === "convention.duplicate") {
    keys.push(`convention:id:${operation.sourceConventionId}`);
  }
  if (operation.kind === "convention.update") {
    const oldRow = await tx.convention.findUnique({ where: { id: conventionId } });
    if (oldRow) keys.push(`convention:key:${scope.scopeType}:${scope.scopeId}:${oldRow.key}:${oldRow.source}`);
  }
  await lockKeys(tx, tenantId, keys);
  const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
    tenantId, operationKey } } });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another convention command");
  }
  const row = await tx.convention.findUnique({ where: { id: conventionId } });
  const source = operation.kind === "convention.duplicate"
    ? await tx.convention.findUnique({ where: { id: operation.sourceConventionId } }) : null;
  const byKey = await tx.convention.findUnique({ where: { tenantId_scopeType_scopeId_key_source: {
    tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId, key: observedKey,
    source: observedSource
  } } });
  if (conventionHash(row) !== prepared.observedHash
    || conventionHash(byKey) !== prepared.observedKeyHash
    || (operation.kind === "convention.duplicate" && conventionHash(source) !== prepared.sourceHash)) {
    throw new ContinuityWriteError("STALE_PREPARE", "The convention changed after preparation");
  }
  if ((row && row.tenantId !== tenantId)
    || ((operation.kind === "convention.create" || operation.kind === "convention.duplicate") && row)
    || (operation.kind === "convention.update" && !row)
    || (operation.kind === "convention.duplicate" && (!source || source.tenantId !== tenantId
      || !equalScope(scopeOf(source), scope)))
    || (byKey && byKey.id !== conventionId)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The convention id or key is already in use");
  }
  const changed = operation.kind === "convention.create" || operation.kind === "convention.duplicate"
    || row!.key !== observedKey || row!.value !== (operation.value ?? row!.value)
    || row!.source !== observedSource;
  const commitOrder = changed ? await nextConventionCommitOrder(tx, tenantId) : null;
  if (operation.kind === "convention.create" || operation.kind === "convention.duplicate") {
    await tx.convention.create({ data: { id: conventionId, tenantId,
      scopeType: scope.scopeType, scopeId: scope.scopeId, projectId: scope.projectId ?? null,
      key: observedKey,
      value: operation.kind === "convention.duplicate" ? prepared.sourceValue! : operation.value,
      source: observedSource,
      updatedAt: continuityNow(), commitOrder: commitOrder! } });
  } else if (changed) {
    await tx.convention.update({ where: { id: conventionId }, data: {
      key: observedKey, value: operation.value ?? row!.value,
      source: observedSource, updatedAt: continuityNow(), commitOrder: commitOrder!
    } });
  }
  if (changed) {
    const actor = actorId(operation.principal);
    const eventType = operation.kind === "convention.create" || operation.kind === "convention.duplicate"
      ? "knowledge.convention_created" : "knowledge.convention_updated";
    const eventId = await recordAudit(tx, { tenantId, operationKey, recordType: "convention",
      recordId: conventionId, scope, eventType, actorId: actor,
      payload: { id: conventionId, key: observedKey,
        value: operation.kind === "convention.duplicate" ? prepared.sourceValue!
          : operation.value ?? row?.value ?? "" } });
    await bumpScope(tx, { tenantId, operationKey, scope, eventId, eventType,
      actorId: actor, recordType: "convention", recordId: conventionId });
  }
  const latest = await tx.conventionRevision.findFirst({ where: { tenantId, conventionId },
    orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
  if (!latest) throw new ContinuityWriteError("HISTORY_MISSING", "The convention history trigger did not run");
  const result: CommitResult = { id: conventionId, revision: latest.captureSeq,
    changed, alreadyApplied: false };
  await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId, operationKey,
    principalType: operation.principal.kind, principalId: actorId(operation.principal),
    action: operation.kind, targetType: "convention", targetId: conventionId,
    payloadHash: prepared.payloadHash, resultJson: result });
  return result;
}

export async function commitConventionWrite(
  prepared: PreparedConventionWrite, tx?: Prisma.TransactionClient
): Promise<CommitResult> {
  if (tx) return commitConventionWriteInTransaction(prepared, tx);
  return withRetry(async () => {
      return await prisma.$transaction((inner) => commitConventionWriteInTransaction(prepared, inner),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The convention write could not commit");
}
