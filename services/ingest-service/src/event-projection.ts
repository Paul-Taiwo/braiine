import type {
  DecisionWrite,
  FactWrite,
  MemoryEventWrite,
  TaskWrite
} from "@one-brain/contracts";
import { embedText, toVectorLiteral } from "@one-brain/embeddings";
import { prisma } from "./db.js";
import { upsertFact, upsertDecision, upsertTask } from "./writes.js";

function normalizeChannels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((e): e is string => typeof e === "string");
}

function scopeMetadata(payloadJson: Record<string, unknown>): { projectId?: string; channels: string[] } {
  const projectId = typeof payloadJson.projectId === "string" ? payloadJson.projectId : undefined;
  return { projectId, channels: normalizeChannels(payloadJson.channels) };
}

function toFactFromEvent(event: MemoryEventWrite): FactWrite | null {
  if (event.eventType !== "fact" && !event.eventType.startsWith("fact.")) return null;
  const payload = event.payloadJson;
  const key = typeof payload.key === "string" ? payload.key : null;
  const valueJson = payload.valueJson;
  if (!key || typeof valueJson !== "object" || valueJson === null || Array.isArray(valueJson)) return null;
  return {
    id: typeof payload.id === "string" ? payload.id : `fact_${event.id}`,
    tenantId: event.tenantId,
    key,
    valueJson: valueJson as Record<string, unknown>,
    confidence: typeof payload.confidence === "number" ? payload.confidence : undefined,
    sourceRef: event.sourceRef,
    category: typeof payload.category === "string" ? payload.category : undefined,
    memoryTier:
      payload.memoryTier === "session" || payload.memoryTier === "user" || payload.memoryTier === "org"
        ? payload.memoryTier
        : undefined,
    linkedFactId: typeof payload.linkedFactId === "string" ? payload.linkedFactId : undefined,
    linkKind:
      payload.linkKind === "supersedes" || payload.linkKind === "extends" || payload.linkKind === "derives"
        ? payload.linkKind
        : undefined,
    validFrom: typeof payload.validFrom === "string" ? payload.validFrom : undefined,
    validUntil: typeof payload.validUntil === "string" ? payload.validUntil : undefined
  };
}

function toDecisionFromEvent(event: MemoryEventWrite): DecisionWrite | null {
  if (event.eventType !== "decision" && !event.eventType.startsWith("decision.")) return null;
  const payload = event.payloadJson;
  const title = typeof payload.title === "string" ? payload.title : null;
  if (!title) return null;
  return {
    id: typeof payload.id === "string" ? payload.id : `decision_${event.id}`,
    tenantId: event.tenantId,
    title,
    rationale: typeof payload.rationale === "string" ? payload.rationale : undefined,
    ownerId: typeof payload.ownerId === "string" ? payload.ownerId : undefined,
    status: typeof payload.status === "string" ? payload.status : "open",
    sourceRef: event.sourceRef
  };
}

function toTaskFromEvent(event: MemoryEventWrite): TaskWrite | null {
  if (event.eventType !== "task" && !event.eventType.startsWith("task.")) return null;
  const payload = event.payloadJson;
  const title = typeof payload.title === "string" ? payload.title : null;
  if (!title) return null;
  return {
    id: typeof payload.id === "string" ? payload.id : `task_${event.id}`,
    tenantId: event.tenantId,
    title,
    assigneeId: typeof payload.assigneeId === "string" ? payload.assigneeId : undefined,
    status: typeof payload.status === "string" ? payload.status : "open",
    dueAt: typeof payload.dueAt === "string" ? payload.dueAt : undefined,
    sourceRef: event.sourceRef
  };
}

const FACT_SIMILARITY_SUPERSEDE = 0.92;

export async function findSimilarFact(params: {
  tenantId: string;
  key: string;
  valueJson: Record<string, unknown>;
  projectId?: string | null;
  confidence?: number | null;
}): Promise<{ id: string; similarity: number } | null> {
  const queryVector = toVectorLiteral(await embedText(`${params.key} ${JSON.stringify(params.valueJson)}`));
  const projectId = params.projectId ?? null;

  const exactKeyMatch = await prisma.fact.findFirst({
    where: {
      tenantId: params.tenantId,
      key: params.key,
      ...(projectId ? { projectId } : {}),
      AND: [
        { OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] },
        ...(params.confidence != null
          ? [{ OR: [{ confidence: null }, { confidence: { lte: Number(params.confidence) } }] }]
          : [])
      ]
    },
    select: { id: true },
    orderBy: { createdAt: "desc" }
  });
  if (exactKeyMatch) return { id: exactKeyMatch.id, similarity: 1.0 };

  const rows = await prisma.$queryRaw<Array<{ sourceId: string; similarity: number }>>`
    SELECT
      source_id AS "sourceId",
      1 - (embedding <=> ${queryVector}::vector) AS similarity
    FROM vector_records
    WHERE tenant_id = ${params.tenantId}
      AND source_table = 'facts'
      AND embedding IS NOT NULL
      AND (${projectId}::text IS NULL OR COALESCE(metadata_json->>'projectId', '') = ${projectId})
    ORDER BY embedding <=> ${queryVector}::vector
    LIMIT 1
  `;

  const best = rows[0];
  if (!best) return null;
  const sim = Number(best.similarity);
  if (!Number.isFinite(sim) || sim < FACT_SIMILARITY_SUPERSEDE) return null;
  return { id: best.sourceId, similarity: sim };
}

export async function projectEvent(event: MemoryEventWrite): Promise<void> {
  const projectedFact = toFactFromEvent(event);
  const projectedDecision = toDecisionFromEvent(event);
  const projectedTask = toTaskFromEvent(event);
  const scope = scopeMetadata(event.payloadJson);

  if (projectedFact) {
    await upsertFact(projectedFact, { channels: scope.channels });
  }

  if (projectedDecision) {
    await upsertDecision(projectedDecision, { channels: scope.channels });
  }

  if (projectedTask) {
    await upsertTask(projectedTask, { channels: scope.channels });
  }
}
