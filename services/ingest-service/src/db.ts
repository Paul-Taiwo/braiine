import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { bootstrapConventions, continuityNow, recordCommand, recordObservation } from "@one-brain/continuity-writes";
import type {
  FeedbackInput,
  MemoryEventQuery,
  MemoryEventRead,
  MemoryEventWrite
} from "@one-brain/contracts";
import { MemoryEventWriteSchema } from "@one-brain/contracts";
import { memoryEventScope } from "./event-scope.js";
import { commitProjection, prepareProjection } from "./command-projection.js";

export { prisma };

export const toJson = (v: unknown): Prisma.InputJsonValue => v as Prisma.InputJsonValue;

export type ScopedLocator = {
  scopeType: "individual" | "org";
  scopeId: string;
  projectId?: string;
  workflowId?: string;
  entityId?: string;
};

export type EventLogWrite = {
  id: string;
  tenantId: string;
  kind?: "command" | "audit";
  actorId?: string;
  agentId?: string | null;
  eventType: string;
  sourceType?: string;
  sourceRef?: string;
  scope: ScopedLocator;
  payloadJson: Record<string, unknown>;
  provenanceJson?: Record<string, unknown>;
  idempotencyKey: string;
  evidenceLinks?: Array<{ linkType: string; targetRef: string; linkedEventId?: string;
    metadataJson?: Record<string, unknown> }>;
};

export type EventLinkWrite = {
  id?: string;
  tenantId: string;
  eventId: string;
  linkType: string;
  targetRef: string;
  linkedEventId?: string;
  metadataJson?: Record<string, unknown>;
};

function isPrismaUniqueError(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}

function toFloat(d: Prisma.Decimal | null | undefined): number | null {
  if (d === null || d === undefined) return null;
  return d.toNumber();
}

function toIso(d: Date | null | undefined): string | null {
  if (!d) return null;
  return d.toISOString();
}

export async function ensureTenant(tenantId: string): Promise<void> {
  await bootstrapConventions(tenantId);
}

export async function insertMemoryEvent(event: MemoryEventWrite, options?: {
  afterProjection?: () => void | Promise<void>;
}): Promise<{ inserted: boolean; id: string }> {
  await ensureTenant(event.tenantId);
  const scope = memoryEventScope(event);

  let inserted = true;
  let canonical = event;
  let projectedAt: Date | null = null;
  try {
    await prisma.memoryEvent.create({
      data: {
        id: event.id,
        tenantId: event.tenantId,
        eventType: event.eventType,
        actorId: event.actorId ?? null,
        sourceType: event.sourceType ?? null,
        sourceRef: event.sourceRef ?? null,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        projectId: scope.projectId ?? null,
        workflowId: scope.workflowId ?? null,
        entityId: scope.entityId ?? null,
        payloadJson: toJson(event.payloadJson),
        idempotencyKey: event.idempotencyKey,
        createdAt: continuityNow()
      },
    });
  } catch (e) {
    if (isPrismaUniqueError(e)) {
      const existing = await prisma.memoryEvent.findFirst({
        where: { tenantId: event.tenantId, idempotencyKey: event.idempotencyKey },
        select: { id: true, tenantId: true, eventType: true, actorId: true, sourceType: true, sourceRef: true, scopeType: true, scopeId: true, projectId: true, workflowId: true, entityId: true, payloadJson: true, idempotencyKey: true, projectedAt: true }
      });
      if (existing) {
        const existingScope = memoryEventScope({
          tenantId: existing.tenantId,
          actorId: existing.actorId ?? undefined,
          scope: existing.scopeType && existing.scopeId
            ? { scopeType: existing.scopeType as "individual" | "org", scopeId: existing.scopeId, projectId: existing.projectId ?? undefined, workflowId: existing.workflowId ?? undefined, entityId: existing.entityId ?? undefined }
            : undefined
        });
        if (existing.actorId !== (event.actorId ?? null)
          || existing.eventType !== event.eventType
          || existing.sourceType !== (event.sourceType ?? null)
          || existing.sourceRef !== (event.sourceRef ?? null)
          || !isDeepStrictEqual(existing.payloadJson, event.payloadJson)
          || existingScope.scopeType !== scope.scopeType
          || existingScope.scopeId !== scope.scopeId
          || (existingScope.projectId ?? null) !== (scope.projectId ?? null)
          || (existingScope.workflowId ?? null) !== (scope.workflowId ?? null)
          || (existingScope.entityId ?? null) !== (scope.entityId ?? null)) {
          throw new MemoryEventIdempotencyConflictError();
        }
        inserted = false;
        projectedAt = existing.projectedAt;
        canonical = MemoryEventWriteSchema.parse({
          ...existing,
          actorId: existing.actorId ?? undefined,
          sourceType: existing.sourceType ?? undefined,
          sourceRef: existing.sourceRef ?? undefined,
          scope: existing.scopeType && existing.scopeId
            ? { scopeType: existing.scopeType, scopeId: existing.scopeId, projectId: existing.projectId ?? undefined, workflowId: existing.workflowId ?? undefined, entityId: existing.entityId ?? undefined }
            : undefined
        });
      } else {
        throw e;
      }
    } else {
      throw e;
    }
  }

  if (projectedAt) return { id: canonical.id, inserted: false };

  const factEvent = canonical.eventType === "fact" || canonical.eventType.startsWith("fact.");
  const decisionEvent = canonical.eventType === "decision" || canonical.eventType.startsWith("decision.");
  const taskEvent = canonical.eventType === "task" || canonical.eventType.startsWith("task.");
  if (factEvent || decisionEvent || taskEvent) {
    if (!inserted && !canonical.scope) throw new MemoryEventProjectionUncertainError();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const prepared = await prepareProjection({ id: canonical.id, tenantId: canonical.tenantId,
        actorId: canonical.actorId ?? null, eventType: canonical.eventType,
        sourceRef: canonical.sourceRef ?? null, scope: memoryEventScope(canonical),
        payload: canonical.payloadJson });
      try {
        await prisma.$transaction(async (tx) => {
      const claimed = await tx.memoryEvent.updateMany({
        where: { tenantId: canonical.tenantId, id: canonical.id, projectedAt: null },
        data: { projectedAt: continuityNow() }
      });
      if (claimed.count === 0) return;
      if (!inserted && canonical.payloadJson.expectedRevision === undefined) {
        const id = typeof canonical.payloadJson.id === "string"
          ? canonical.payloadJson.id
          : `${factEvent ? "fact" : decisionEvent ? "decision" : "task"}_${canonical.id}`;
        const { scopeType, scopeId } = memoryEventScope(canonical);
        const inEventScope = { tenantId: canonical.tenantId, scopeType, scopeId };
        const target = factEvent
          ? await tx.factRevision.findFirst({ where: { ...inEventScope, factId: id }, select: { factId: true } })
          : decisionEvent
            ? await tx.decisionRevision.findFirst({ where: { ...inEventScope, decisionId: id }, select: { decisionId: true } })
            : await tx.taskRevision.findFirst({ where: { ...inEventScope, taskId: id }, select: { taskId: true } });
        if (target) throw new MemoryEventProjectionUncertainError();
      }
      if (prepared) await commitProjection(prepared, tx);
      await options?.afterProjection?.();
        }, { timeout: 30_000 });
        break;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "STALE_PREPARE" || attempt === 2) throw error;
      }
    }
    return { id: canonical.id, inserted };
  }

  await prisma.memoryEvent.updateMany({
    where: { tenantId: canonical.tenantId, id: canonical.id, projectedAt: null },
    data: { projectedAt: continuityNow() }
  });
  return { id: canonical.id, inserted };
}

class MemoryEventProjectionUncertainError extends Error {
  readonly code = "PROJECTION_UNCERTAIN";

  constructor() {
    super("PROJECTION_UNCERTAIN: Legacy event projection or scope is ambiguous; reconcile before retrying");
  }
}

class MemoryEventIdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT";
  constructor() {
    super("IDEMPOTENCY_CONFLICT: A memory event key already belongs to a different command");
  }
}

export async function appendEventLog(event: EventLogWrite): Promise<{ inserted: boolean; id: string }> {
  await ensureTenant(event.tenantId);

  const normalizedProvenance: Record<string, unknown> = {
    source: event.sourceRef ?? event.sourceType ?? "unknown",
    storedBy: event.actorId ?? "system",
    capturedAt: continuityNow().toISOString(),
    ...(event.provenanceJson ?? {})
  };

  try {
    const id = await prisma.$transaction((tx) => (event.kind === "audit" ? recordObservation : recordCommand)(tx, {
      id: event.id, tenantId: event.tenantId, scope: event.scope,
      eventType: event.eventType, actorId: event.actorId ?? null,
      sourceRef: event.sourceRef ?? event.sourceType ?? "unknown",
      payload: event.payloadJson, idempotencyKey: event.idempotencyKey,
      provenance: normalizedProvenance, agentId: event.agentId ?? null,
      sourceType: event.sourceType ?? null,
      workflowId: event.scope.workflowId ?? null, entityId: event.scope.entityId ?? null,
      evidenceLinks: event.evidenceLinks
    }));
    return { id, inserted: true };
  } catch (e) {
    if (isPrismaUniqueError(e)) {
      const existing = await prisma.eventLog.findFirst({
        where: { tenantId: event.tenantId, idempotencyKey: event.idempotencyKey },
        select: { id: true, kind: true, scopeType: true, scopeId: true, projectId: true,
          workflowId: true, entityId: true, actorId: true, eventType: true, sourceType: true,
          sourceRef: true, payloadJson: true }
      });
      if (existing) {
        if (existing.kind !== (event.kind ?? "command") || existing.scopeType !== event.scope.scopeType
          || existing.scopeId !== event.scope.scopeId
          || existing.projectId !== (event.scope.projectId ?? null)
          || existing.workflowId !== (event.scope.workflowId ?? null)
          || existing.entityId !== (event.scope.entityId ?? null)
          || existing.actorId !== (event.actorId ?? null)
          || existing.eventType !== event.eventType
          || existing.sourceType !== (event.sourceType ?? null)
          || existing.sourceRef !== (event.sourceRef ?? event.sourceType ?? "unknown")
          || !isDeepStrictEqual(existing.payloadJson, event.payloadJson)) {
          throw new ContinuityCommandConflictError();
        }
        return { id: existing.id, inserted: false };
      }
    }
    throw e;
  }
}

class ContinuityCommandConflictError extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT";
  constructor() {
    super("IDEMPOTENCY_CONFLICT: An event key already belongs to a different command");
  }
}

export async function appendEventLink(link: EventLinkWrite): Promise<{ inserted: boolean; id: string }> {
  await ensureTenant(link.tenantId);
  const linkId = link.id ?? randomUUID();

  try {
    const row = await prisma.eventLink.create({
      data: {
        id: linkId,
        tenantId: link.tenantId,
        eventId: link.eventId,
        linkType: link.linkType,
        targetRef: link.targetRef,
        linkedEventId: link.linkedEventId ?? null,
        metadataJson: toJson(link.metadataJson ?? {})
      },
      select: { id: true }
    });
    return { id: row.id, inserted: true };
  } catch (e) {
    if (isPrismaUniqueError(e)) {
      const existing = await prisma.eventLink.findFirstOrThrow({
        where: { tenantId: link.tenantId, eventId: link.eventId, linkType: link.linkType, targetRef: link.targetRef },
        select: { id: true }
      });
      return { id: existing.id, inserted: false };
    }
    throw e;
  }
}

export async function listConventions(input: {
  tenantId: string;
  scope: ScopedLocator;
  category?: string;
  excludeIds?: string[];
  denyAll?: boolean;
}): Promise<Array<{ key: string; value: string; source: string }>> {
  if (input.denyAll) return [];
  const rows = await prisma.convention.findMany({
    where: {
      tenantId: input.tenantId,
      archivedAt: null,
      OR: [
        { scopeType: "org", scopeId: input.tenantId },
        { scopeType: input.scope.scopeType, scopeId: input.scope.scopeId },
        ...(input.scope.projectId
          ? [{ scopeType: "project", scopeId: input.scope.projectId }]
          : [])
      ],
      ...(input.category ? { category: input.category } : {}),
      ...(input.excludeIds?.length ? { id: { notIn: input.excludeIds } } : {})
    },
    orderBy: [{ commitOrder: "desc" }, { updatedAt: "desc" }, { source: "asc" }],
    select: { key: true, value: true, source: true, scopeType: true, commitOrder: true, updatedAt: true }
  });

  const priority = (scopeType: string) => scopeType === "individual" ? 0 : scopeType === "project" ? 1 : 2;
  const connector = (source: string) => source.startsWith("source://") && source.includes("#connection=");
  const sorted = [...rows].sort((a, b) =>
    priority(a.scopeType) - priority(b.scopeType)
    || Number(connector(a.source)) - Number(connector(b.source))
    || (a.commitOrder === b.commitOrder ? 0 : a.commitOrder > b.commitOrder ? -1 : 1)
    || b.updatedAt.getTime() - a.updatedAt.getTime()
    || a.source.localeCompare(b.source));
  const seen = new Set<string>();
  const result: Array<{ key: string; value: string; source: string }> = [];
  for (const r of sorted) {
    if (!seen.has(r.key)) {
      seen.add(r.key);
      result.push({ key: r.key, value: r.value, source: r.source });
    }
  }
  return result;
}

export async function queryMemoryEvents(query: MemoryEventQuery, actorId: string): Promise<MemoryEventRead[]> {
  const rows = await prisma.memoryEvent.findMany({
    where: {
      tenantId: query.tenantId,
      OR: [
        { scopeType: "org" },
        { scopeType: "individual", scopeId: actorId },
        { scopeType: null, actorId },
        { scopeType: null, actorId: null }
      ],
      ...(query.eventType ? { eventType: query.eventType } : {}),
      ...(query.before ? { createdAt: { lt: new Date(query.before) } } : {})
    },
    orderBy: { createdAt: "desc" },
    take: query.limit,
    select: {
      id: true,
      tenantId: true,
      eventType: true,
      actorId: true,
      sourceType: true,
      sourceRef: true,
      scopeType: true,
      scopeId: true,
      projectId: true,
      workflowId: true,
      entityId: true,
      payloadJson: true,
      idempotencyKey: true,
      createdAt: true,
      projectedAt: true
    }
  });

  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenantId,
    eventType: r.eventType,
    actorId: r.actorId,
    sourceType: r.sourceType,
    sourceRef: r.sourceRef,
    scope: memoryEventScope({
      tenantId: r.tenantId,
      actorId: r.actorId ?? undefined,
      scope: r.scopeType && r.scopeId
        ? { scopeType: r.scopeType as "individual" | "org", scopeId: r.scopeId, projectId: r.projectId ?? undefined, workflowId: r.workflowId ?? undefined, entityId: r.entityId ?? undefined }
        : undefined
    }),
    payloadJson: r.payloadJson as Record<string, unknown>,
    idempotencyKey: r.idempotencyKey,
    createdAt: r.createdAt.toISOString(),
    projectedAt: r.projectedAt?.toISOString() ?? null
  }));
}

export async function recordPolicyTrace(input: {
  tenantId: string;
  packetId: string;
  actorId: string;
  tool: string;
  request: unknown;
  policyTrace: Record<string, unknown>;
  outputMeta: Record<string, unknown>;
}): Promise<void> {
  await ensureTenant(input.tenantId);
  await prisma.packetTrace.create({
    data: {
      id: randomUUID(),
      tenantId: input.tenantId,
      packetId: input.packetId,
      actorId: input.actorId,
      inputJson: toJson({ tool: input.tool, request: input.request }),
      retrievalTraceJson: toJson({}),
      policyTraceJson: toJson(input.policyTrace),
      outputMetaJson: toJson(input.outputMeta)
    }
  });
}

export async function recordFeedback(feedback: FeedbackInput): Promise<void> {
  const dedupeKey = createHash("sha256")
    .update(`${feedback.packetId}|${feedback.actorId}|${feedback.rating}|${feedback.note ?? ""}`)
    .digest("hex");
  await insertMemoryEvent({
    id: `evt_feedback_${dedupeKey}`,
    tenantId: feedback.tenantId,
    eventType: "feedback.recorded",
    actorId: feedback.actorId,
    sourceType: "mcp",
    sourceRef: `packet://${feedback.packetId}`,
    payloadJson: {
      packetId: feedback.packetId,
      rating: feedback.rating,
      note: feedback.note ?? null
    },
    idempotencyKey: `feedback_${dedupeKey}`
  });
}

export { toFloat, toIso };
export { findSimilarFact } from "./event-projection.js";
