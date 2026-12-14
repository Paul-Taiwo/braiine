import type {
  DecisionWrite,
  FactWrite,
  TaskWrite
} from "@one-brain/contracts";
import { prisma, toJson, upsertVectorRecord, ensureTenant } from "./db.js";
import { findSimilarFact } from "./event-projection.js";

export type WriteChannels = { channels?: string[] };

// The primary key is (tenantId, id): ids are tenant-local names. Upserting on the
// compound key means the same id coexists as distinct rows across tenants, and a
// write can only ever create or update the row within its own tenant.
async function tenantScopedWrite(
  table: "fact" | "decision" | "task",
  id: string,
  tenantId: string,
  createData: Record<string, unknown>,
  updateData: Record<string, unknown>
): Promise<void> {
  const model = prisma[table] as {
    upsert: (args: unknown) => Promise<unknown>;
  };
  await model.upsert({
    where: { tenantId_id: { tenantId, id } },
    create: { id, tenantId, ...createData },
    update: updateData
  });
}

export async function upsertFact(fact: FactWrite, opts: WriteChannels = {}): Promise<void> {
  await ensureTenant(fact.tenantId);
  const strategy = fact.conflictStrategy ?? "auto";
  let supersedesFactId = fact.supersedesFactId ?? null;
  let linkedFactId = fact.linkedFactId ?? null;
  let linkKind = fact.linkKind ?? null;
  const memoryTier = fact.memoryTier ?? "user";
  const now = Date.now();
  const validFrom = fact.validFrom ? new Date(fact.validFrom) : null;
  const validUntil = fact.validUntil
    ? new Date(fact.validUntil)
    : memoryTier === "session"
      ? new Date(now + 24 * 60 * 60 * 1000)
      : null;

  if (linkedFactId !== null && linkKind === "supersedes") {
    supersedesFactId = linkedFactId;
  }

  // Block write if an active same-key fact with higher confidence already exists
  if (strategy !== "always_insert" && supersedesFactId === null && fact.confidence !== undefined && fact.confidence !== null) {
    const dominant = await prisma.fact.findFirst({
      where: {
        tenantId: fact.tenantId,
        key: fact.key,
        id: { not: fact.id },
        OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
        confidence: { gt: Number(fact.confidence) }
      },
      select: { id: true }
    });
    if (dominant) return; // higher-confidence fact owns this key — reject the write
  }

  if (strategy !== "always_insert" && supersedesFactId === null) {
    const similar = await findSimilarFact({
      tenantId: fact.tenantId,
      key: fact.key,
      valueJson: fact.valueJson,
      projectId: fact.scope?.projectId ?? null,
      confidence: fact.confidence ?? null
    });
    if (similar && similar.id !== fact.id) {
      if (strategy === "skip_if_similar") return;
      // If this is an exact-key match and incoming confidence < existing, skip the write entirely
      // (prevents low-confidence facts from polluting the store alongside high-confidence ones)
      if (similar.similarity === 1.0 && fact.confidence !== undefined && fact.confidence !== null) {
        const existing = await prisma.fact.findFirst({ where: { id: similar.id, tenantId: fact.tenantId }, select: { confidence: true } });
        if (existing?.confidence !== null && existing?.confidence !== undefined) {
          if (Number(fact.confidence) < Number(existing.confidence)) return;
        }
      }
      supersedesFactId = similar.id;
      if (linkedFactId === null) linkedFactId = similar.id;
      if (linkKind === null) linkKind = "supersedes";
    }
  }

  if (supersedesFactId !== null && linkedFactId === null) {
    linkedFactId = supersedesFactId;
  }
  if (supersedesFactId !== null && linkKind === null) {
    linkKind = "supersedes";
  }

  await tenantScopedWrite(
    "fact",
    fact.id,
    fact.tenantId,
    {
      key: fact.key,
      valueJson: toJson(fact.valueJson),
      confidence: fact.confidence ?? null,
      sourceRef: fact.sourceRef ?? null,
      category: fact.category ?? null,
      memoryTier,
      projectId: fact.scope?.projectId ?? null,
      scopeType: fact.scope?.scopeType ?? "org",
      scopeId: fact.scope?.scopeId ?? (fact.storedBy ?? "system"),
      validFrom,
      validUntil,
      supersedesFactId,
      linkedFactId,
      linkKind,
      storedBy: fact.storedBy ?? "system",
      sessionRef: fact.sessionRef ?? null,
      agentId: fact.agentId ?? null
    },
    {
      key: fact.key,
      valueJson: toJson(fact.valueJson),
      confidence: fact.confidence ?? null,
      sourceRef: fact.sourceRef ?? null,
      category: fact.category ?? null,
      memoryTier,
      projectId: fact.scope?.projectId ?? null,
      scopeType: fact.scope?.scopeType ?? undefined,
      scopeId: fact.scope?.scopeId ?? undefined,
      validFrom,
      validUntil,
      supersedesFactId,
      linkedFactId,
      linkKind,
      storedBy: fact.storedBy ?? "system",
      sessionRef: fact.sessionRef ?? undefined,
      agentId: fact.agentId ?? null
    }
  );

  if (supersedesFactId !== null && supersedesFactId !== fact.id) {
    await prisma.fact.updateMany({
      where: { id: supersedesFactId, tenantId: fact.tenantId },
      data: { validUntil: new Date(now - 1000) }
    });
  }

  await upsertVectorRecord({
    tenantId: fact.tenantId,
    sourceTable: "facts",
    sourceId: fact.id,
    chunkText: `${fact.key} ${JSON.stringify(fact.valueJson)}`,
    metadata: {
      projectId: fact.scope?.projectId ?? null,
      channels: opts.channels ?? [],
      confidence: fact.confidence ?? 0.6,
      category: fact.category ?? null,
      memoryTier,
      linkedFactId,
      linkKind,
      sourceRef: fact.sourceRef ?? null,
      citation: `fact://${fact.id}`,
      updatedAt: new Date().toISOString()
    }
  });
}

export async function upsertDecision(decision: DecisionWrite, opts: WriteChannels = {}): Promise<void> {
  await ensureTenant(decision.tenantId);
  await tenantScopedWrite(
    "decision",
    decision.id,
    decision.tenantId,
    {
      title: decision.title,
      rationale: decision.rationale ?? null,
      ownerId: decision.ownerId ?? null,
      status: decision.status,
      sourceRef: decision.sourceRef ?? null,
      projectId: decision.scope?.projectId ?? null,
      storedBy: decision.storedBy ?? "system",
      sessionRef: decision.sessionRef ?? null
    },
    {
      title: decision.title,
      rationale: decision.rationale ?? null,
      ownerId: decision.ownerId ?? null,
      status: decision.status,
      sourceRef: decision.sourceRef ?? null,
      projectId: decision.scope?.projectId ?? null,
      storedBy: decision.storedBy ?? "system",
      sessionRef: decision.sessionRef ?? undefined
    }
  );

  await upsertVectorRecord({
    tenantId: decision.tenantId,
    sourceTable: "decisions",
    sourceId: decision.id,
    chunkText: `${decision.title} ${decision.rationale ?? ""}`.trim(),
    metadata: {
      projectId: decision.scope?.projectId ?? null,
      channels: opts.channels ?? [],
      confidence: 0.8,
      sourceRef: decision.sourceRef ?? null,
      citation: `decision://${decision.id}`,
      updatedAt: new Date().toISOString()
    }
  });
}

export async function upsertTask(task: TaskWrite, opts: WriteChannels = {}): Promise<void> {
  await ensureTenant(task.tenantId);
  await tenantScopedWrite(
    "task",
    task.id,
    task.tenantId,
    {
      title: task.title,
      assigneeId: task.assigneeId ?? null,
      status: task.status,
      dueAt: task.dueAt ? new Date(task.dueAt) : null,
      sourceRef: task.sourceRef ?? null,
      projectId: task.scope?.projectId ?? null,
      storedBy: task.storedBy ?? "system",
      sessionRef: task.sessionRef ?? null
    },
    {
      title: task.title,
      assigneeId: task.assigneeId ?? null,
      status: task.status,
      dueAt: task.dueAt ? new Date(task.dueAt) : null,
      sourceRef: task.sourceRef ?? null,
      projectId: task.scope?.projectId ?? null,
      storedBy: task.storedBy ?? "system",
      sessionRef: task.sessionRef ?? undefined
    }
  );

  await upsertVectorRecord({
    tenantId: task.tenantId,
    sourceTable: "tasks",
    sourceId: task.id,
    chunkText: `${task.title} ${task.status}`.trim(),
    metadata: {
      projectId: task.scope?.projectId ?? null,
      channels: opts.channels ?? [],
      confidence: task.status === "done" ? 0.7 : 0.85,
      sourceRef: task.sourceRef ?? null,
      citation: `task://${task.id}`,
      updatedAt: new Date().toISOString()
    }
  });
}
