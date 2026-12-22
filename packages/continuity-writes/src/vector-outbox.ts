import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { embedTexts, toVectorLiteral } from "@one-brain/embeddings";
import { continuityNow } from "./clock.js";
import { bumpScope } from "./core/audit.js";
import { formatContinuityError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { scopeOf } from "./core/principals.js";
import { withRetry } from "./core/retry.js";
import { tagContinuityTransaction } from "./core/statement-tag.js";
import { upsertVector } from "./core/vectors.js";
import { flagPossibleDuplicate } from "./possible-duplicates.js";

export type VectorRecordKind = "fact" | "decision" | "task";

const POSSIBLE_DUPLICATE_THRESHOLD = 0.92;
const POSSIBLE_DUPLICATE_CANDIDATE_LIMIT = 20;

export async function queueVectorIndex(tx: Prisma.TransactionClient, input: {
  tenantId: string; kind: VectorRecordKind; id: string; revision: number;
  similarityStrategy?: "auto" | "skip_if_similar";
}): Promise<void> {
  await tagContinuityTransaction(tx);
  await tx.continuityOutbox.create({ data: {
    id: randomUUID(), tenantId: input.tenantId, queueName: "vector-index",
    jobKey: `${input.kind}:${input.id}:${input.revision}`,
    payloadJson: { kind: input.kind, id: input.id, revision: input.revision,
      similarityStrategy: input.similarityStrategy },
    availableAt: continuityNow(), createdAt: continuityNow()
  } });
}

type VectorJob = { kind: VectorRecordKind; id: string; revision: number;
  similarityStrategy?: "auto" | "skip_if_similar"; reembed?: boolean };

export async function queueReembedAll(input: { tenantId: string; generation: number }): Promise<{ queued: number }> {
  const { tenantId, generation } = input;
  const [facts, decisions, tasks] = await Promise.all([
    prisma.fact.findMany({ where: { tenantId, archivedAt: null }, select: { id: true, revision: true } }),
    prisma.decision.findMany({ where: { tenantId, status: { not: "archived" } }, select: { id: true, revision: true } }),
    prisma.task.findMany({ where: { tenantId, status: { not: "archived" } }, select: { id: true, revision: true } })
  ]);
  const targets = [
    ...facts.map((row) => ({ kind: "fact" as const, ...row })),
    ...decisions.map((row) => ({ kind: "decision" as const, ...row })),
    ...tasks.map((row) => ({ kind: "task" as const, ...row }))
  ];
  const now = continuityNow();
  const result = await prisma.continuityOutbox.createMany({ skipDuplicates: true,
    data: targets.map(({ kind, id, revision }) => ({
      id: randomUUID(), tenantId, queueName: "vector-index",
      jobKey: `${kind}:${id}:${revision}:g${generation}`,
      payloadJson: { kind, id, revision, reembed: true },
      availableAt: now, createdAt: now
    })) });
  return { queued: result.count };
}

export async function requeueDeadVectorJobs(tenantId: string): Promise<number> {
  const result = await prisma.continuityOutbox.updateMany({ where: { tenantId, queueName: "vector-index",
    status: "dead" }, data: { status: "pending", attempts: 0, availableAt: continuityNow() } });
  return result.count;
}

function parseJob(value: Prisma.JsonValue): VectorJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid vector job");
  const kind = value.kind;
  if (kind !== "fact" && kind !== "decision" && kind !== "task") throw new Error("Invalid vector kind");
  if (typeof value.id !== "string" || !Number.isInteger(value.revision)) throw new Error("Invalid vector target");
  return { kind, id: value.id, revision: value.revision as number,
    similarityStrategy: value.similarityStrategy === "auto" || value.similarityStrategy === "skip_if_similar"
      ? value.similarityStrategy : undefined,
    reembed: value.reembed === true };
}

async function findCrossKeySimilarity(tx: Prisma.TransactionClient, tenantId: string, id: string, key: string,
  scopeType: string, scopeId: string, projectId: string | null,
  embedding: string): Promise<Array<{ id: string; revision: number; similarity: number }>> {
  const now = continuityNow();
  return tx.$queryRaw<Array<{ id: string; revision: number; similarity: number }>>`
    SELECT f.id, f.revision,
      1 - (vr.embedding <=> ${embedding}::vector) AS similarity
    FROM vector_records vr
    JOIN facts f ON f.tenant_id = vr.tenant_id AND f.id = vr.source_id
    WHERE vr.tenant_id = ${tenantId} AND vr.source_table = 'facts'
      AND f.id <> ${id} AND f.key <> ${key}
      AND f.scope_type = ${scopeType} AND f.scope_id = ${scopeId}
      AND f.project_id IS NOT DISTINCT FROM ${projectId}::text
      AND f.archived_at IS NULL
      AND (f.valid_from IS NULL OR f.valid_from <= ${now})
      AND (f.valid_until IS NULL OR f.valid_until > ${now})
      AND (vr.metadata_json->>'revision') = f.revision::text
      AND 1 - (vr.embedding <=> ${embedding}::vector) >= ${POSSIBLE_DUPLICATE_THRESHOLD}
    ORDER BY vr.embedding <=> ${embedding}::vector, f.id ASC
    LIMIT ${POSSIBLE_DUPLICATE_CANDIDATE_LIMIT}
  `;
}

async function applySimilarityFollowup(tx: Prisma.TransactionClient, input: {
  tenantId: string; job: VectorJob; embedding: string; source: NonNullable<Awaited<ReturnType<Prisma.TransactionClient["fact"]["findUnique"]>>>;
  candidate: { id: string; revision: number; similarity: number }; operationKey: string;
}): Promise<string | null> {
  const { tenantId, candidate, source } = input;
  const peer = await tx.fact.findUnique({ where: { tenantId_id: { tenantId, id: candidate.id } } });
  const now = continuityNow();
  if (!peer || source.revision !== input.job.revision || peer.revision !== candidate.revision
    || source.archivedAt || peer.archivedAt || peer.key === source.key
    || peer.scopeType !== source.scopeType || peer.scopeId !== source.scopeId
    || peer.projectId !== source.projectId
    || (source.validFrom && source.validFrom > now) || (source.validUntil && source.validUntil <= now)
    || (peer.validFrom && peer.validFrom > now) || (peer.validUntil && peer.validUntil <= now)) return null;
  const matched = await tx.$queryRaw<Array<{ similarity: number; revision: string | null }>>`
    SELECT 1 - (embedding <=> ${input.embedding}::vector) AS similarity,
      metadata_json->>'revision' AS revision
    FROM vector_records WHERE tenant_id = ${tenantId}
      AND source_table = 'facts' AND source_id = ${candidate.id}`;
  if (!matched[0] || Number(matched[0].similarity) < POSSIBLE_DUPLICATE_THRESHOLD
    || matched[0].revision !== String(peer.revision)) return null;
  return flagPossibleDuplicate(tx, { tenantId, source, candidate: peer,
    similarity: Number(matched[0].similarity), operationKey: input.operationKey });
}

async function readVectorTarget(db: typeof prisma | Prisma.TransactionClient,
  tenantId: string, job: VectorJob) {
  const target = { tenantId_id: { tenantId, id: job.id } };
  if (job.kind === "fact") {
    const row = await db.fact.findUnique({ where: target });
    return row && { revision: row.revision, live: row.archivedAt === null,
      similarityEligible: (!row.validFrom || row.validFrom <= continuityNow())
        && (!row.validUntil || row.validUntil > continuityNow()),
      key: row.key, text: `${row.key} ${JSON.stringify(row.valueJson)}`,
      scopeType: row.scopeType, scopeId: row.scopeId, projectId: row.projectId,
      confidence: Number(row.confidence ?? 0.6), sourceRef: row.sourceRef,
      category: row.category, memoryTier: row.memoryTier };
  }
  if (job.kind === "decision") {
    const row = await db.decision.findUnique({ where: target });
    return row && { revision: row.revision, live: row.status !== "archived",
      text: `${row.title} ${row.rationale ?? ""}`.trim(),
      scopeType: row.scopeType, scopeId: row.scopeId, projectId: row.projectId,
      confidence: 0.8, sourceRef: row.sourceRef };
  }
  const row = await db.task.findUnique({ where: target });
  return row && { revision: row.revision, live: row.status !== "archived",
    text: `${row.title} ${row.status}`.trim(),
    scopeType: row.scopeType, scopeId: row.scopeId, projectId: row.projectId,
    confidence: row.status === "done" ? 0.7 : 0.85, sourceRef: row.sourceRef };
}

async function processVectorJob(tenantId: string, job: VectorJob, embedding: string): Promise<void> {
  const row = await readVectorTarget(prisma, tenantId, job);
  if (!row || row.revision !== job.revision || !row.live) return;
  await withRetry(() => prisma.$transaction(async (tx) => {
    if (job.kind === "fact") {
      const scopeLock = hash(["vector-duplicate-scope", tenantId, row.scopeType,
        row.scopeId, row.projectId ?? null]).slice(0, 15);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt(`0x${scopeLock}`)})`;
    }
    await tx.$queryRaw`SELECT id FROM ${Prisma.raw(job.kind === "fact" ? "facts"
      : job.kind === "decision" ? "decisions" : "tasks")}
      WHERE tenant_id = ${tenantId} AND id = ${job.id} FOR UPDATE`;
    const current = await readVectorTarget(tx, tenantId, job);
    if (!current || current.revision !== job.revision || !current.live) return;
    const sourceTable = `${job.kind}s`;
    const metadataJson = JSON.stringify({
      scopeType: current.scopeType, scopeId: current.scopeId, projectId: current.projectId,
      citation: `${job.kind}://${job.id}`,
      confidence: current.confidence,
      sourceRef: current.sourceRef, updatedAt: continuityNow().toISOString(),
      revision: current.revision,
      ...("category" in current ? { category: current.category, memoryTier: current.memoryTier } : {})
    });
    await upsertVector(tx, { vectorId: hash([tenantId, sourceTable, job.id]), tenantId,
      sourceTable, sourceId: job.id, chunkText: current.text, embedding, metadataJson });
    if (job.reembed) return;
    if (job.kind !== "fact" || !("similarityEligible" in current)
      || !current.similarityEligible) return;
    const source = await tx.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: job.id } } });
    const candidates = await findCrossKeySimilarity(tx, tenantId, job.id, source.key,
      source.scopeType, source.scopeId, source.projectId, embedding);
    const operationKey = `fact-duplicate-job:${hash([tenantId, job.id, job.revision])}`;
    let firstEventId: string | null = null;
    for (const candidate of candidates) {
      await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId}
        AND id = ${candidate.id} FOR UPDATE`;
      const eventId = await applySimilarityFollowup(tx, { tenantId, job, embedding,
        source, candidate, operationKey });
      firstEventId ??= eventId;
    }
    if (firstEventId) {
      const actor = source.storedBy ?? "continuity-writes";
      await bumpScope(tx, { tenantId, operationKey,
        scope: scopeOf(source), eventId: firstEventId,
        eventType: "knowledge.fact_possible_duplicate_detected", actorId: actor,
        recordType: "fact", recordId: source.id });
    }
  }, { timeout: 30_000 }), "The vector job could not complete");
}

type ClaimedVectorJob = { id: string; tenantId: string; payloadJson: Prisma.JsonValue; attempts: number };
type PreparedVectorJob = { row: ClaimedVectorJob; job: VectorJob; text: string };

async function claimVectorJobs(tenantId: string | undefined, count: number): Promise<ClaimedVectorJob[]> {
  const now = continuityNow();
  const leaseUntil = new Date(now.getTime() + 5 * 60_000);
  return prisma.$queryRaw<ClaimedVectorJob[]>`
    WITH chosen AS (
      SELECT id FROM continuity_outbox
      WHERE queue_name = 'vector-index' AND status IN ('pending', 'dispatching')
        AND attempts < 5 AND available_at <= ${now}
        ${tenantId ? Prisma.sql`AND tenant_id = ${tenantId}` : Prisma.empty}
      ORDER BY created_at, id LIMIT ${count} FOR UPDATE SKIP LOCKED
    )
    UPDATE continuity_outbox AS outbox
    SET status = 'dispatching', attempts = outbox.attempts + 1, available_at = ${leaseUntil}
    FROM chosen WHERE outbox.id = chosen.id
    RETURNING outbox.id, outbox.tenant_id AS "tenantId",
      outbox.payload_json AS "payloadJson", outbox.attempts
  `;
}

async function finishVectorJob(row: ClaimedVectorJob, error?: unknown): Promise<void> {
  if (error === undefined) {
    await prisma.continuityOutbox.updateMany({ where: { id: row.id, status: "dispatching",
      attempts: row.attempts }, data: { status: "sent", sentAt: continuityNow(), lastError: null } });
  } else {
    await prisma.continuityOutbox.updateMany({ where: { id: row.id, status: "dispatching",
      attempts: row.attempts }, data: { status: row.attempts >= 5 ? "dead" : "pending",
      lastError: formatContinuityError(error),
      availableAt: new Date(continuityNow().getTime() + 1_000) } });
  }
}

async function embedPreparedJobs(items: PreparedVectorJob[]): Promise<Array<{
  item: PreparedVectorJob; embedding?: string; error?: unknown
}>> {
  if (items.length === 0) return [];
  try {
    const vectors = await embedTexts(items.map((item) => item.text));
    return items.map((item, index) => ({ item, embedding: toVectorLiteral(vectors[index]!) }));
  } catch (error) {
    if (items.length === 1) return [{ item: items[0]!, error }];
    const middle = Math.floor(items.length / 2);
    const halves = await Promise.all([
      embedPreparedJobs(items.slice(0, middle)), embedPreparedJobs(items.slice(middle))
    ]);
    return halves.flat();
  }
}

async function processVectorBatch(rows: ClaimedVectorJob[]): Promise<{ processed: number; failed: number }> {
  let processed = 0;
  let failed = 0;
  const prepared: PreparedVectorJob[] = [];
  for (const row of rows) {
    try {
      const job = parseJob(row.payloadJson);
      const current = await readVectorTarget(prisma, row.tenantId, job);
      if (!current || current.revision !== job.revision || !current.live) {
        await finishVectorJob(row);
        processed += 1;
      } else {
        prepared.push({ row, job, text: current.text });
      }
    } catch (error) {
      await finishVectorJob(row, error);
      failed += 1;
    }
  }
  const embedded = await embedPreparedJobs(prepared);
  for (let index = 0; index < embedded.length; index += 8) {
    const results = await Promise.all(embedded.slice(index, index + 8).map(async ({ item, embedding, error }) => {
      if (error !== undefined || embedding === undefined) {
        await finishVectorJob(item.row, error ?? new Error("Embedding was not returned"));
        return false;
      }
      try {
        await processVectorJob(item.row.tenantId, item.job, embedding);
        await finishVectorJob(item.row);
        return true;
      } catch (cause) {
        await finishVectorJob(item.row, cause);
        return false;
      }
    }));
    for (const success of results) {
      if (success) processed += 1;
      else failed += 1;
    }
  }
  return { processed, failed };
}

export async function drainVectorOutbox(input: { tenantId?: string; maxJobs?: number } = {}): Promise<{
  processed: number; failed: number
}> {
  await prisma.continuityOutbox.updateMany({ where: { queueName: "vector-index",
    status: { in: ["pending", "dispatching"] }, attempts: { gte: 5 },
    ...(input.tenantId ? { tenantId: input.tenantId } : {}) }, data: { status: "dead" } });
  let processed = 0;
  let failed = 0;
  const limit = input.maxJobs ?? 1_000;
  while (processed + failed < limit) {
    const batches: ClaimedVectorJob[][] = [];
    let claimed = 0;
    for (let batch = 0; batch < 4; batch += 1) {
      const remaining = limit - processed - failed - claimed;
      if (remaining <= 0) break;
      const rows = await claimVectorJobs(input.tenantId, Math.min(64, remaining));
      if (rows.length === 0) break;
      batches.push(rows);
      claimed += rows.length;
    }
    if (batches.length === 0) break;
    const results = await Promise.all(batches.map(processVectorBatch));
    for (const result of results) {
      processed += result.processed;
      failed += result.failed;
    }
  }
  return { processed, failed };
}
