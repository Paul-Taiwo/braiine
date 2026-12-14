import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { commit, commitProjectedConvention, commitRecord, prepare, prepareProjectedConvention, prepareRecord,
  continuityNow, type FactInput, type PreparedConvention, type PreparedFact, type PreparedRecord } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { retryable } from "@one-brain/continuity-writes";

type Scope = { scopeType: "individual" | "org"; scopeId: string; projectId?: string | null };

export type ProjectionCommand = {
  id: string;
  tenantId: string;
  actorId: string | null;
  eventType: string;
  sourceRef: string | null;
  scope: Scope;
  payload: Record<string, unknown>;
};

export type PreparedProjection =
  | { kind: "fact"; id: string; prepared: PreparedFact }
  | { kind: "decision" | "task"; id: string; prepared: PreparedRecord }
  | { kind: "convention"; id: string; prepared: PreparedConvention }
  | null;

export async function prepareProjection(command: ProjectionCommand): Promise<PreparedProjection> {
  const { payload, eventType, tenantId } = command;
  const scope = { ...command.scope, projectId: command.scope.projectId ?? undefined };
  const actorId = command.actorId;
  if (!actorId) throw new Error("PROJECTION_UNCERTAIN: Command actor is missing");
  const principal = { kind: "user" as const, userId: actorId };
  const operationId = `projection:${command.id}`;
  const recordSourceRef = typeof payload.sourceRef === "string" ? payload.sourceRef : undefined;
  const expectedRevision = typeof payload.expectedRevision === "number" ? payload.expectedRevision : undefined;
  if (eventType === "fact" || eventType.startsWith("fact.")) {
    const key = typeof payload.key === "string" ? payload.key : null;
    const valueJson = payload.valueJson;
    if (!key || !valueJson || typeof valueJson !== "object" || Array.isArray(valueJson)) return null;
    const id = typeof payload.id === "string" ? payload.id : `fact_${command.id}`;
    const fact: FactInput = { id, tenantId, scope, operationId, expectedRevision, key,
      valueJson: valueJson as Record<string, unknown>, storedBy: actorId,
      sourceRef: recordSourceRef,
      confidence: typeof payload.confidence === "number" ? payload.confidence : undefined,
      category: typeof payload.category === "string" ? payload.category : undefined,
      memoryTier: payload.memoryTier === "session" || payload.memoryTier === "user" || payload.memoryTier === "org"
        ? payload.memoryTier : undefined,
      validFrom: typeof payload.validFrom === "string" ? payload.validFrom : undefined,
      validUntil: typeof payload.validUntil === "string" ? payload.validUntil : undefined,
      supersedesFactId: typeof payload.supersedesFactId === "string" ? payload.supersedesFactId : undefined,
      linkedFactId: typeof payload.linkedFactId === "string" ? payload.linkedFactId : undefined,
      linkKind: payload.linkKind === "supersedes" || payload.linkKind === "extends" || payload.linkKind === "derives"
        ? payload.linkKind : undefined,
      conflictStrategy: payload.conflictStrategy === "auto" || payload.conflictStrategy === "always_insert"
        || payload.conflictStrategy === "skip_if_similar" ? payload.conflictStrategy : undefined };
    return { kind: "fact", id, prepared: await prepare({ kind: "fact.upsert", operationKey: operationId,
      principal, fact, expectedRevision }) };
  }
  if (eventType === "decision" || eventType.startsWith("decision.")) {
    const title = typeof payload.title === "string" ? payload.title : null;
    if (!title) return null;
    const id = typeof payload.id === "string" ? payload.id : `decision_${command.id}`;
    const input = { id, tenantId, scope, operationId, expectedRevision, title,
      rationale: typeof payload.rationale === "string" ? payload.rationale : undefined,
      ownerId: typeof payload.ownerId === "string" ? payload.ownerId : undefined,
      status: typeof payload.status === "string" ? payload.status : "open",
      sourceRef: recordSourceRef, storedBy: actorId };
    return { kind: "decision", id, prepared: await prepareRecord("decision", input, principal) };
  }
  if (eventType === "task" || eventType.startsWith("task.")) {
    const title = typeof payload.title === "string" ? payload.title : null;
    if (!title) return null;
    const id = typeof payload.id === "string" ? payload.id : `task_${command.id}`;
    const input = { id, tenantId, scope, operationId, expectedRevision, title,
      assigneeId: typeof payload.assigneeId === "string" ? payload.assigneeId : undefined,
      status: typeof payload.status === "string" ? payload.status : "open",
      dueAt: typeof payload.dueAt === "string" ? payload.dueAt : undefined,
      sourceRef: recordSourceRef, storedBy: actorId };
    return { kind: "task", id, prepared: await prepareRecord("task", input, principal) };
  }
  if (eventType === "convention" || eventType.startsWith("convention.")) {
    const key = typeof payload.key === "string" ? payload.key : null;
    const value = typeof payload.value === "string" ? payload.value : null;
    if (!key || !value) return null;
    const logicalId = typeof payload.id === "string" ? payload.id : `conv_${command.id}`;
    const id = logicalId.startsWith("conv_capture_") ? logicalId
      : `conv_capture_${createHash("sha256").update(JSON.stringify([tenantId, logicalId])).digest("hex")}`;
    return { kind: "convention", id, prepared: await prepareProjectedConvention({ id, tenantId,
      scope, key, value, operationKey: operationId, principal,
      category: typeof payload.category === "string" ? payload.category : null }) };
  }
  return null;
}

export async function commitProjection(prepared: Exclude<PreparedProjection, null>, tx: Prisma.TransactionClient): Promise<void> {
  if (prepared.kind === "fact") await commit(prepared.prepared, { tx });
  else if (prepared.kind === "convention") await commitProjectedConvention(prepared.prepared, tx);
  else await commitRecord(prepared.prepared, tx);
}

export async function projectQueuedRecord(command: ProjectionCommand & {
  workflowId: string | null; entityId: string | null;
}, options?: { afterRecordWrite?: () => void | Promise<void> }): Promise<boolean> {
  const { tenantId, id: eventId } = command;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prepared = await prepareProjection(command);
    if (!prepared) return false;
    try {
      await prisma.$transaction(async (tx) => {
    const job = await tx.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId } }, data: { updatedAt: continuityNow() },
      select: { attemptCount: true, finishedAt: true, factProjectionTracked: true,
        factProjectedAt: true, decisionProjectionTracked: true, decisionProjectedAt: true }
    });
    if (prepared.kind === "fact" || prepared.kind === "decision") {
      const tracked = prepared.kind === "fact" ? job.factProjectionTracked : job.decisionProjectionTracked;
      const projectedAt = prepared.kind === "fact" ? job.factProjectedAt : job.decisionProjectedAt;
      if (projectedAt) return;
      if (!tracked) {
        const existing = prepared.kind === "fact"
          ? await tx.fact.findUnique({ where: { tenantId_id: { tenantId, id: prepared.id } }, select: { id: true } })
          : await tx.decision.findUnique({ where: { tenantId_id: { tenantId, id: prepared.id } }, select: { id: true } });
        if (job.attemptCount !== 1 || job.finishedAt || existing) {
          throw new Error("PROJECTION_UNCERTAIN: Legacy event has no atomic projection receipt; reconcile before retrying");
        }
      }
    }
    await commitProjection(prepared, tx);
    await options?.afterRecordWrite?.();
    if (prepared.kind === "fact") {
      await tx.projectionJob.update({ where: { tenantId_eventId: { tenantId, eventId } },
        data: { factProjectionTracked: true, factProjectedAt: continuityNow() } });
    } else if (prepared.kind === "decision") {
      await tx.projectionJob.update({ where: { tenantId_eventId: { tenantId, eventId } },
        data: { decisionProjectionTracked: true, decisionProjectedAt: continuityNow() } });
    }
      }, { timeout: 30_000 });
      return true;
    } catch (error) {
      if (((error as { code?: unknown }).code !== "STALE_PREPARE" && !retryable(error)) || attempt === 2) throw error;
    }
  }
  return true;
}
