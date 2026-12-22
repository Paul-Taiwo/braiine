import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import type { DecisionWrite, FactWrite, TaskWrite } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { embedText, toVectorLiteral } from "@one-brain/embeddings";
import { bootstrapConventions, commitProjectedConvention, prepareProjectedConvention } from "./conventions.js";
import { commit, prepare } from "./facts.js";
import { commitRecord, prepareRecord } from "./records.js";
import { stableStringify } from "./core/hash.js";
import { upsertVector } from "./core/vectors.js";

const lockClient = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });

type FixtureOptions = {
  actorId?: string;
  audit?: { actorId: string; sourceType: string };
  auditEvent?: { eventType: string; sourceType: string; sourceRef: string };
  operationKey?: string;
  payloadHash?: string;
};

async function fixtureActor(tenantId: string, actorId: string): Promise<void> {
  await bootstrapConventions(tenantId);
  await prisma.user.createMany({ data: [{ id: actorId, email: `${actorId}@fixture.local` }], skipDuplicates: true });
  await prisma.userTenantMembership.createMany({ data: [{ tenantId, userId: actorId, role: "owner" }], skipDuplicates: true });
}

function fixtureScope(input: { tenantId: string; storedBy?: string; scope?: {
  scopeType: "individual" | "org"; scopeId: string; projectId?: string;
} }) {
  return input.scope ?? { scopeType: "org" as const, scopeId: input.tenantId };
}

function fixtureActorId(input: { tenantId: string; storedBy?: string; scope?: {
  scopeType: "individual" | "org"; scopeId: string;
} }, options?: FixtureOptions): string {
  return input.scope?.scopeType === "individual" ? input.scope.scopeId
    : options?.audit?.actorId ?? options?.actorId ?? input.storedBy ?? `fixture-owner-${input.tenantId}`;
}

export async function upsertFact(input: FactWrite, options?: FixtureOptions): Promise<void> {
  const existing = await prisma.fact.findUnique({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.id } }, select: {
    scopeType: true, scopeId: true, projectId: true } });
  const scope = fixtureScope({ ...input, scope: input.scope ?? (existing ? {
    scopeType: existing.scopeType === "individual" ? "individual" : "org",
    scopeId: existing.scopeId, projectId: existing.projectId ?? undefined } : undefined) });
  const actorId = fixtureActorId({ ...input, scope }, options);
  await fixtureActor(input.tenantId, actorId);
  const operationKey = input.operationId ?? randomUUID();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await prisma.fact.findUnique({ where: { tenantId_id: {
      tenantId: input.tenantId, id: input.id } }, select: { revision: true } });
    const fact = { ...input, scope, storedBy: input.storedBy ?? actorId,
      expectedRevision: input.expectedRevision ?? current?.revision };
    try {
      await commit(await prepare({ kind: "fact.upsert", operationKey,
        principal: { kind: "user", userId: actorId }, fact,
        expectedRevision: fact.expectedRevision }));
      return;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "STALE_PREPARE" || attempt === 2) throw error;
    }
  }
}

export async function upsertDecision(input: DecisionWrite, options?: FixtureOptions): Promise<void> {
  const current = await prisma.decision.findUnique({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.id } }, select: {
    revision: true, scopeType: true, scopeId: true, projectId: true } });
  const scope = fixtureScope({ ...input, scope: input.scope ?? (current ? {
    scopeType: current.scopeType === "individual" ? "individual" : "org",
    scopeId: current.scopeId, projectId: current.projectId ?? undefined } : undefined) });
  const actorId = fixtureActorId({ ...input, scope }, options);
  await fixtureActor(input.tenantId, actorId);
  const prepared = await prepareRecord("decision", { ...input, scope,
    storedBy: input.storedBy ?? actorId,
    expectedRevision: input.expectedRevision ?? current?.revision }, { kind: "user", userId: actorId });
  await commitRecord(prepared);
}

export function taskOperationOptions(task: TaskWrite, actorId: string): FixtureOptions {
  const payloadHash = createHash("sha256")
    .update(stableStringify({ actorId, task })).digest("hex");
  const operationKey = task.operationId
    ? createHash("sha256").update(stableStringify({ actorId, operationId: task.operationId })).digest("hex")
    : payloadHash;
  return { actorId, operationKey, payloadHash };
}

export async function upsertTask(input: TaskWrite, options?: FixtureOptions): Promise<{
  alreadyApplied: boolean; revision?: number;
}> {
  const current = await prisma.task.findUnique({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.id } }, select: {
    revision: true, scopeType: true, scopeId: true, projectId: true } });
  const scope = fixtureScope({ ...input, scope: input.scope ?? (current ? {
    scopeType: current.scopeType === "individual" ? "individual" : "org",
    scopeId: current.scopeId, projectId: current.projectId ?? undefined } : undefined) });
  const actorId = fixtureActorId({ ...input, scope }, options);
  await fixtureActor(input.tenantId, actorId);
  const prepared = await prepareRecord("task", { ...input, scope,
    storedBy: input.storedBy ?? actorId,
    expectedRevision: input.expectedRevision ?? current?.revision }, { kind: "user", userId: actorId });
  if (options?.auditEvent) {
    prepared.auditEventType = options.auditEvent.eventType;
  }
  const result = await commitRecord(prepared);
  return { alreadyApplied: result.alreadyApplied, revision: result.revision };
}

export async function upsertVectorRecord(input: {
  tenantId: string; sourceTable: string; sourceId: string; chunkText: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  const embedding = toVectorLiteral(await embedText(input.chunkText));
  await upsertVector(prisma, { vectorId: createHash("sha256")
    .update(`${input.tenantId}:${input.sourceTable}:${input.sourceId}`).digest("hex"),
    tenantId: input.tenantId, sourceTable: input.sourceTable, sourceId: input.sourceId,
    chunkText: input.chunkText, embedding, metadataJson: JSON.stringify(input.metadata) });
}

export async function upsertIngestedConvention(input: {
  id: string; tenantId: string; scope: { scopeType: "individual" | "org"; scopeId: string;
    projectId?: string }; key: string; value: string; source: string;
  category?: string | null; actorId: string;
}): Promise<void> {
  await fixtureActor(input.tenantId, input.actorId);
  const prepared = await prepareProjectedConvention({ ...input,
    operationKey: randomUUID(), principal: { kind: "user", userId: input.actorId } });
  await prisma.$transaction((tx) => commitProjectedConvention(prepared, tx));
}

export async function holdFactRow(tenantId: string, id: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let ready!: (pid: number) => void;
  const pidReady = new Promise<number>((resolve) => { ready = resolve; });
  const done = lockClient.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
    const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    ready(row!.pid);
    await released;
  }, { timeout: 30_000 });
  const pid = await Promise.race([pidReady, done.then(() => { throw new Error("The lock holder ended early"); })]);
  return { pid, release, done };
}

export async function waitForBlockedBy(pid: number): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [waiter] = await lockClient.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiter) return waiter.pid;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Nothing waited on the held lock");
}
