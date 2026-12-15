import { hash } from "./hash.js";
import { lockKeys } from "./locks.js";
import { Principal, Scope, actorId, authorizeScope } from "./principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./receipts.js";
import { CommitResult } from "../facts.js";
import { continuityNow } from "../clock.js";
import { prisma, snapshotEventResourceAudience } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { tagContinuityTransaction } from "./statement-tag.js";

export type ScopeBumpInput = Parameters<typeof bumpScope>[1];

export type ExtractedBatch = { operationKey: string; bumps: ScopeBumpInput[];
  anchorRecord?: { recordType: string; recordId: string };
  deletingFactIds?: Set<string> };

export async function bumpOrQueue(tx: Prisma.TransactionClient, input: ScopeBumpInput,
  batch?: ExtractedBatch): Promise<void> {
  if (batch) batch.bumps.push({ ...input, operationKey: batch.operationKey });
  else await bumpScope(tx, input);
}

export type CommandEventInput = {
  id: string; tenantId: string; scope: Scope; eventType: string; actorId: string | null;
  sourceRef: string; payload: Record<string, unknown>; idempotencyKey: string;
  provenance?: Record<string, unknown>; agentId?: string | null; sourceType?: string | null;
  workflowId?: string | null; entityId?: string | null;
  evidenceLinks?: Array<{ linkType: string; targetRef: string; linkedEventId?: string;
    metadataJson?: Record<string, unknown> }>;
};

export async function recordEvent(tx: Prisma.TransactionClient, input: CommandEventInput,
  kind: "command" | "audit"): Promise<string> {
  await tagContinuityTransaction(tx);
  const ref = /^(artifact|folder):\/\/(.+)$/.exec(input.sourceRef);
  const resourceType = ref?.[1] ?? (input.eventType.startsWith("artifact.") ? "artifact"
    : input.eventType.startsWith("folder.") ? "folder" : null);
  const resourceId = ref?.[2] ?? (typeof input.payload.id === "string" ? input.payload.id : null);
  const audience = (resourceType === "artifact" || resourceType === "folder") && resourceId
    ? await snapshotEventResourceAudience(tx, { tenantId: input.tenantId, resourceType,
      resourceId, scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
      actorId: input.actorId }) : null;
  const event = await tx.eventLog.create({ data: {
    id: input.id, tenantId: input.tenantId, scopeType: input.scope.scopeType, createdAt: continuityNow(),
    scopeId: input.scope.scopeId, projectId: input.scope.projectId ?? null,
    workflowId: input.workflowId ?? null, entityId: input.entityId ?? null,
    eventType: input.eventType, kind, actorId: input.actorId,
    agentId: input.agentId ?? null, sourceType: input.sourceType ?? null,
    sourceRef: input.sourceRef, resourceType, resourceId,
    payloadJson: input.payload as Prisma.InputJsonValue,
    provenanceJson: { ...(input.provenance ?? {}),
      ...(audience ? { resourceAudience: audience } : {}) } as Prisma.InputJsonValue,
    idempotencyKey: input.idempotencyKey
  } });
  if (kind === "command") {
    if (input.evidenceLinks?.length) {
      await tx.eventLink.createMany({ data: input.evidenceLinks.map((link) => ({
        id: randomUUID(), tenantId: input.tenantId, eventId: event.id,
        linkType: link.linkType, targetRef: link.targetRef,
        linkedEventId: link.linkedEventId ?? null,
        metadataJson: (link.metadataJson ?? {}) as Prisma.InputJsonValue,
        createdAt: continuityNow()
      })), skipDuplicates: true });
    }
    await tx.continuityOutbox.create({ data: { id: randomUUID(), tenantId: input.tenantId,
      queueName: "projection", jobKey: event.id,
      payloadJson: { tenantId: input.tenantId, eventId: event.id },
      availableAt: continuityNow(), createdAt: continuityNow() } });
  }
  return event.id;
}

export async function recordCommand(tx: Prisma.TransactionClient, input: CommandEventInput): Promise<string> {
  return recordEvent(tx, input, "command");
}

export async function recordObservation(tx: Prisma.TransactionClient, input: CommandEventInput): Promise<string> {
  return recordEvent(tx, input, "audit");
}

export async function recordAudit(tx: Prisma.TransactionClient, input: {
  tenantId: string; operationKey: string; recordType: string; recordId: string;
  scope: Scope; eventType: string; actorId: string; payload: Record<string, unknown>;
  sourceRef?: string;
}): Promise<string> {
  await tagContinuityTransaction(tx);
  const audience = (input.recordType === "artifact" || input.recordType === "folder")
    ? await snapshotEventResourceAudience(tx, { tenantId: input.tenantId,
      resourceType: input.recordType, resourceId: input.recordId,
      scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
      actorId: input.actorId }) : null;
  const event = await tx.eventLog.create({ data: {
    id: randomUUID(), tenantId: input.tenantId, scopeType: input.scope.scopeType, createdAt: continuityNow(),
    scopeId: input.scope.scopeId, projectId: input.scope.projectId ?? null,
    eventType: input.eventType, kind: "audit", operationKey: input.operationKey,
    actorId: input.actorId, sourceType: "continuity-writes",
    sourceRef: input.sourceRef ?? `${input.recordType}://${input.recordId}`,
    resourceType: input.recordType, resourceId: input.recordId,
    payloadJson: input.payload as Prisma.InputJsonValue,
    provenanceJson: { source: "continuity-writes", storedBy: input.actorId,
      capturedAt: continuityNow().toISOString(), ...(audience ? { resourceAudience: audience } : {}) },
    idempotencyKey: `audit:${hash([input.operationKey, input.recordType, input.recordId,
      input.scope.scopeType, input.scope.scopeId])}`
  } });
  if (input.recordType === "artifact" || input.recordType === "folder") {
    await tx.eventLog.update({ where: { id: event.id }, data: {
      resourceType: input.recordType, resourceId: input.recordId
    } });
  }
  return event.id;
}

export async function bumpScope(tx: Prisma.TransactionClient, input: {
  tenantId: string; operationKey: string; scope: Scope; eventId: string; eventType: string; actorId: string;
  recordType: string; recordId: string;
}): Promise<void> {
  await tagContinuityTransaction(tx);
  const { tenantId, scope, operationKey, eventId } = input;
  await tx.$queryRaw`
    SELECT version FROM working_state
    WHERE tenant_id = ${tenantId} AND scope_type = ${scope.scopeType}
      AND scope_id = ${scope.scopeId} AND state_key = 'last_event'
    FOR UPDATE
  `;
  const stateValue = JSON.stringify({
    eventId, eventType: input.eventType, actorId: input.actorId,
    sourceRef: `${input.recordType}://${input.recordId}`,
    scope: { scopeType: scope.scopeType, scopeId: scope.scopeId, projectId: scope.projectId ?? null },
    observedAt: continuityNow().toISOString()
  });
  const rows = await tx.$queryRaw<Array<{ version: bigint }>>`
    INSERT INTO working_state
      (tenant_id, scope_type, scope_id, state_key, state_value, version, source_event_id, updated_at)
    VALUES (${tenantId}, ${scope.scopeType}, ${scope.scopeId}, 'last_event', ${stateValue}::jsonb, 1, ${eventId}, ${continuityNow()})
    ON CONFLICT (tenant_id, scope_type, scope_id, state_key)
    DO UPDATE SET state_value = EXCLUDED.state_value,
      version = working_state.version + 1,
      source_event_id = EXCLUDED.source_event_id, updated_at = EXCLUDED.updated_at
    RETURNING version
  `;
  await tx.workingStateRevision.update({
    where: { tenantId_scopeType_scopeId_stateKey_version: {
      tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId,
      stateKey: "last_event", version: rows[0]!.version
    } },
    data: { operationKey, capturedAt: continuityNow() }
  });
}

export async function projectGenericCommand(input: {
  id: string; tenantId: string; scope: Scope; eventType: string;
  payload: Record<string, unknown>; principal: Principal;
}): Promise<CommitResult> {
  const operationKey = `projection:${input.id}`;
  const payloadHash = hash([input.eventType, input.scope, input.payload]);
  return prisma.$transaction(async (tx) => {
    await authorizeScope(tx, input.principal, input.tenantId, input.scope, null);
    await lockKeys(tx, input.tenantId, [`operation:${operationKey}`]);
    const receipt = await tx.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId: input.tenantId, operationKey } } });
    if (receipt) {
      return replayCommitReceipt(receipt, payloadHash, "The event changed after projection");
    }
    const actor = actorId(input.principal);
    const eventType = "knowledge.event_recorded";
    const resourceType = input.eventType.includes("upsert_fact") ? "fact"
      : input.eventType.includes("record_decision") ? "decision"
        : input.eventType.includes("record_task") ? "task"
          : input.eventType.startsWith("artifact.") ? "artifact"
            : input.eventType.startsWith("folder.") ? "folder" : null;
    const resourceId = typeof input.payload.id === "string" ? input.payload.id : null;
    const eventId = await recordAudit(tx, { tenantId: input.tenantId, operationKey,
      recordType: resourceType ?? "event", recordId: resourceId ?? input.id, scope: input.scope, eventType,
      actorId: actor, payload: { commandEventId: input.id, eventType: input.eventType },
      sourceRef: resourceId && resourceType ? `${resourceType}://${resourceId}` : undefined });
    await bumpScope(tx, { tenantId: input.tenantId, operationKey,
      scope: input.scope, eventId, eventType, actorId: actor,
      recordType: resourceType ?? "event", recordId: resourceId ?? input.id });
    const result: CommitResult = { id: input.id, revision: 0, changed: true, alreadyApplied: false };
    await writeOperationReceipt(tx, { createdAt: continuityNow(), tenantId: input.tenantId, operationKey,
      principalType: input.principal.kind, principalId: actor, action: "event.project",
      targetType: "event", targetId: input.id, payloadHash, resultJson: result });
    return result;
  }, { timeout: 30_000 });
}
