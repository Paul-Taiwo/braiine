import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { embedText, toVectorLiteral } from "@one-brain/embeddings";
import type {
  FeedbackInput,
  MemoryEventQuery,
  MemoryEventRead,
  MemoryEventWrite
} from "@one-brain/contracts";
import { projectEvent as _projectEvent } from "./event-projection.js";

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
  actorId?: string;
  agentId?: string | null;
  eventType: string;
  sourceType?: string;
  sourceRef?: string;
  scope: ScopedLocator;
  payloadJson: Record<string, unknown>;
  provenanceJson?: Record<string, unknown>;
  idempotencyKey: string;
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

// upsertVectorRecord stays as raw SQL — the embedding column is Unsupported in Prisma.
export async function upsertVectorRecord(params: {
  tenantId: string;
  sourceTable: string;
  sourceId: string;
  chunkText: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  const vectorId = createHash("sha256")
    .update(`${params.tenantId}:${params.sourceTable}:${params.sourceId}`)
    .digest("hex");
  const embedding = toVectorLiteral(await embedText(params.chunkText));
  const metadataJson = JSON.stringify(params.metadata);

  await prisma.$executeRaw`
    INSERT INTO vector_records (vector_id, tenant_id, source_table, source_id, chunk_text, embedding, metadata_json)
    VALUES (${vectorId}, ${params.tenantId}, ${params.sourceTable}, ${params.sourceId}, ${params.chunkText}, ${embedding}::vector, ${metadataJson}::jsonb)
    ON CONFLICT (vector_id) DO UPDATE SET
      chunk_text    = EXCLUDED.chunk_text,
      embedding     = EXCLUDED.embedding,
      metadata_json = EXCLUDED.metadata_json
  `;
}

export async function ensureTenant(tenantId: string): Promise<void> {
  // INSERT ... ON CONFLICT DO NOTHING returns 1 for new rows, 0 for existing.
  // This avoids the racey timestamp heuristic used previously.
  // New tenants start their 14-day trial immediately (pricing v2).
  const inserted = await prisma.$executeRaw`
    INSERT INTO tenants (id, name, created_at, trial_ends_at)
    VALUES (${tenantId}, ${tenantId}, now(), now() + interval '14 days')
    ON CONFLICT (id) DO NOTHING
  `;

  if (inserted === 1) {
    const starters = [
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

    for (const c of starters) {
      await prisma.convention.upsert({
        where: { tenantId_scopeType_scopeId_key: { tenantId, scopeType: "org", scopeId: tenantId, key: c.key } },
        create: { id: `conv_starter_${tenantId}_${c.key}`, tenantId, scopeType: "org", scopeId: tenantId, category: c.category, key: c.key, value: c.value, source: "system" },
        update: {}
      });
    }
  }
}

export async function insertMemoryEvent(event: MemoryEventWrite): Promise<{ inserted: boolean; id: string }> {
  await ensureTenant(event.tenantId);

  try {
    const row = await prisma.memoryEvent.create({
      data: {
        id: event.id,
        tenantId: event.tenantId,
        eventType: event.eventType,
        actorId: event.actorId ?? null,
        sourceType: event.sourceType ?? null,
        sourceRef: event.sourceRef ?? null,
        payloadJson: toJson(event.payloadJson),
        idempotencyKey: event.idempotencyKey
      },
      select: { id: true }
    });
    await _projectEvent(event);
    return { id: row.id, inserted: true };
  } catch (e) {
    if (isPrismaUniqueError(e)) {
      // The conflict may be on (tenantId, idempotencyKey) — the idempotent-retry
      // case — or on the global `id` PK (a reused id). Only the former is idempotent;
      // if no matching idempotency row exists, rethrow rather than mask an id clash.
      const existing = await prisma.memoryEvent.findFirst({
        where: { tenantId: event.tenantId, idempotencyKey: event.idempotencyKey },
        select: { id: true }
      });
      if (existing) return { id: existing.id, inserted: false };
    }
    throw e;
  }
}

export async function appendEventLog(event: EventLogWrite): Promise<{ inserted: boolean; id: string }> {
  await ensureTenant(event.tenantId);

  const normalizedProvenance: Record<string, unknown> = {
    source: event.sourceRef ?? event.sourceType ?? "unknown",
    storedBy: event.actorId ?? "system",
    capturedAt: new Date().toISOString(),
    ...(event.provenanceJson ?? {})
  };

  try {
    const row = await prisma.eventLog.create({
      data: {
        id: event.id,
        tenantId: event.tenantId,
        scopeType: event.scope.scopeType,
        scopeId: event.scope.scopeId,
        projectId: event.scope.projectId ?? null,
        workflowId: event.scope.workflowId ?? null,
        entityId: event.scope.entityId ?? null,
        eventType: event.eventType,
        actorId: event.actorId ?? null,
        agentId: event.agentId ?? null,
        sourceType: event.sourceType ?? null,
        sourceRef: event.sourceRef ?? null,
        payloadJson: toJson(event.payloadJson),
        provenanceJson: toJson(normalizedProvenance),
        idempotencyKey: event.idempotencyKey
      },
      select: { id: true }
    });
    return { id: row.id, inserted: true };
  } catch (e) {
    if (isPrismaUniqueError(e)) {
      const existing = await prisma.eventLog.findFirst({
        where: { tenantId: event.tenantId, idempotencyKey: event.idempotencyKey },
        select: { id: true }
      });
      if (existing) return { id: existing.id, inserted: false };
    }
    throw e;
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
}): Promise<Array<{ key: string; value: string; source: string }>> {
  // Always cascade: org-level (tenant-wide) + current scope + project-level if scoped.
  // This ensures starter conventions seeded at org level are always visible regardless of caller scope.
  const rows = await prisma.convention.findMany({
    where: {
      tenantId: input.tenantId,
      OR: [
        { scopeType: "org", scopeId: input.tenantId },
        { scopeType: input.scope.scopeType, scopeId: input.scope.scopeId },
        ...(input.scope.projectId
          ? [{ scopeType: "project", scopeId: input.scope.projectId }]
          : [])
      ],
      ...(input.category ? { category: input.category } : {})
    },
    orderBy: [{ updatedAt: "desc" }, { key: "asc" }],
    select: { key: true, value: true, source: true, scopeType: true }
  });

  // Dedup: narrower scope wins when multiple scopes define the same key.
  const priority = (s: string) => (s === input.scope.scopeType ? 0 : s === "project" ? 1 : 2);
  const sorted = [...rows].sort((a, b) => priority(a.scopeType) - priority(b.scopeType));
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

export async function queryMemoryEvents(query: MemoryEventQuery): Promise<MemoryEventRead[]> {
  const rows = await prisma.memoryEvent.findMany({
    where: {
      tenantId: query.tenantId,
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
      payloadJson: true,
      idempotencyKey: true,
      createdAt: true
    }
  });

  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenantId,
    eventType: r.eventType,
    actorId: r.actorId,
    sourceType: r.sourceType,
    sourceRef: r.sourceRef,
    payloadJson: r.payloadJson as Record<string, unknown>,
    idempotencyKey: r.idempotencyKey,
    createdAt: r.createdAt.toISOString()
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
export { upsertFact, upsertDecision, upsertTask } from "./writes.js";
export { findSimilarFact, projectEvent } from "./event-projection.js";
