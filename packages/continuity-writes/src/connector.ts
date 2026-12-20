import { PreparedArtifactCreate, PreparedArtifactDelete, PreparedArtifactUpdate, commitArtifactCreateInTransaction, commitArtifactDeleteInTransaction, commitArtifactUpdateInTransaction } from "./artifacts.js";
import { PreparedConvention, ProjectedConventionInput, commitProjectedConvention, prepareProjectedConvention, projectedConventionSource } from "./conventions.js";
import { ExtractedBatch, ScopeBumpInput, bumpOrQueue, bumpScope, recordAudit } from "./core/audit.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { WriteLockKey, factLockKeys, lockPreparedKeys } from "./core/locks.js";
import { Principal, Scope, actorId, authorizeWriteScope, equalScope } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { tagContinuityTransaction } from "./core/statement-tag.js";
import { closeOpenPossibleDuplicates } from "./possible-duplicates.js";
import { type ConnectorArtifactChunk } from "./core/vectors.js";
import { CommitResult, FactInput, PreparedFact, commit, prepare, setHistoryRevision } from "./facts.js";
import { DecisionInput, PreparedRecord, TaskInput, commitRecord, prepareRecord } from "./records.js";
import { continuityNow } from "./clock.js";
import { prisma } from "@one-brain/db";
import { embedQueryText, embedText, toVectorLiteral } from "@one-brain/embeddings";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

export type ExtractedClaimInput =
  | { kind: "fact"; value: FactInput }
  | { kind: "decision"; value: DecisionInput }
  | { kind: "task"; value: TaskInput }
  | { kind: "convention"; value: Omit<ProjectedConventionInput, "principal" | "operationKey"> };

export type PreparedExtractedClaims = { operationKey: string; principal: Principal;
  tenantId: string; scope: Scope; claims: Array<
  | { kind: "fact"; value: PreparedFact; original: Extract<ExtractedClaimInput, { kind: "fact" }>;
    deletionGeneration: number | null }
  | { kind: "decision"; value: PreparedRecord; original: Extract<ExtractedClaimInput, { kind: "decision" }>;
    deletionGeneration: number | null; similarDecisionId?: string | null;
    decisionScopeHash?: string }
  | { kind: "task"; value: PreparedRecord; original: Extract<ExtractedClaimInput, { kind: "task" }>;
    deletionGeneration: number | null }
  | { kind: "convention"; value: PreparedConvention; original: Extract<ExtractedClaimInput, { kind: "convention" }>;
    deletionGeneration: number | null }
> };

export type ExtractedClaimResult = CommitResult & { kind: ExtractedClaimInput["kind"]; inputId: string };

async function findSimilarDecision(db: Prisma.TransactionClient, input: DecisionInput,
  embedding: string): Promise<string | null> {
  const exact = await db.decision.findFirst({ where: { tenantId: input.tenantId,
    scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    projectId: input.scope.projectId ?? null, status: { not: "archived" },
    title: input.title, rationale: input.rationale ?? null, id: { not: input.id } },
  select: { id: true }, orderBy: [{ createdAt: "desc" }, { id: "asc" }] });
  if (exact) return exact.id;
  const rows = await db.$queryRaw<Array<{ id: string; similarity: number }>>`
    SELECT d.id, 1 - (vr.embedding <=> ${embedding}::vector) AS similarity
    FROM vector_records vr
    JOIN decisions d ON d.tenant_id = vr.tenant_id AND d.id = vr.source_id
    WHERE vr.tenant_id = ${input.tenantId} AND vr.source_table = 'decisions'
      AND vr.embedding IS NOT NULL AND d.id <> ${input.id}
      AND d.scope_type = ${input.scope.scopeType} AND d.scope_id = ${input.scope.scopeId}
      AND d.project_id IS NOT DISTINCT FROM ${input.scope.projectId ?? null}::text
      AND d.status <> 'archived'
    ORDER BY vr.embedding <=> ${embedding}::vector, d.created_at DESC, d.id ASC
    LIMIT 1
  `;
  const candidate = rows[0];
  if (candidate && Number(candidate.similarity) >= 0.92) return candidate.id;
  const pending = await db.$queryRaw<Array<{ id: string; title: string; rationale: string | null }>>`
    SELECT d.id, d.title, d.rationale FROM decisions d
    WHERE d.tenant_id = ${input.tenantId} AND d.id <> ${input.id}
      AND d.scope_type = ${input.scope.scopeType} AND d.scope_id = ${input.scope.scopeId}
      AND d.project_id IS NOT DISTINCT FROM ${input.scope.projectId ?? null}::text
      AND d.status <> 'archived'
      AND NOT EXISTS (SELECT 1 FROM vector_records vr
        WHERE vr.tenant_id = d.tenant_id AND vr.source_table = 'decisions'
          AND vr.source_id = d.id)
    ORDER BY d.created_at DESC, d.id ASC
  `;
  const query = JSON.parse(embedding) as number[];
  const queryNorm = Math.sqrt(query.reduce((sum, value) => sum + value * value, 0));
  for (const row of pending) {
    const vector = await embedQueryText(`${row.title} ${row.rationale ?? ""}`.trim());
    const dot = query.reduce((sum, value, index) => sum + value * (vector[index] ?? 0), 0);
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (queryNorm > 0 && norm > 0 && dot / (queryNorm * norm) >= 0.92) return row.id;
  }
  return null;
}

async function decisionScopeHash(db: Prisma.TransactionClient, input: DecisionInput,
  excludeIds: string[]): Promise<string> {
  const rows = await db.decision.findMany({ where: { tenantId: input.tenantId,
    scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    projectId: input.scope.projectId ?? null, status: { not: "archived" },
    id: { notIn: excludeIds } },
  select: { id: true, revision: true, title: true, rationale: true }, orderBy: { id: "asc" } });
  return hash(rows);
}

function cosineSimilarity(left: string, right: string): number {
  const a = JSON.parse(left) as number[];
  const b = JSON.parse(right) as number[];
  const dot = a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
  const aNorm = Math.sqrt(a.reduce((sum, value) => sum + value * value, 0));
  const bNorm = Math.sqrt(b.reduce((sum, value) => sum + value * value, 0));
  return aNorm > 0 && bNorm > 0 ? dot / (aNorm * bNorm) : 0;
}

async function attachSimilarDecisionEvidence(db: Prisma.TransactionClient,
  claim: Extract<PreparedExtractedClaims["claims"][number], { kind: "decision" }>,
  decisionId: string, batch: ExtractedBatch): Promise<CommitResult> {
  const input = claim.original.value;
  const operationKey = claim.value.operationKey;
  const existingReceipt = await db.continuityOperation.findUnique({ where: {
    tenantId_operationKey: { tenantId: input.tenantId, operationKey }
  } });
  if (existingReceipt) return replayCommitReceipt(existingReceipt, claim.value.payloadHash,
    "The extracted decision belongs to another payload");
  await db.$queryRaw`SELECT id FROM decisions WHERE tenant_id = ${input.tenantId}
    AND id = ${decisionId} FOR UPDATE`;
  const decision = await db.decision.findUniqueOrThrow({ where: { tenantId_id: {
    tenantId: input.tenantId, id: decisionId } }, select: { revision: true } });
  const sourceRef = input.sourceRef ?? "ingest://text";
  const payload = { id: decisionId, extractedId: input.id, title: input.title,
    rationale: input.rationale ?? null, sourceRef };
  const idempotencyKey = `audit:${hash([batch.operationKey, "decision", decisionId,
    input.scope.scopeType, input.scope.scopeId])}`;
  let event = await db.eventLog.findFirst({ where: { tenantId: input.tenantId,
    eventType: "knowledge.decision_evidence_attached", resourceType: "decision",
    resourceId: decisionId, scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    payloadJson: { equals: payload } }, select: { id: true } });
  event ??= await db.eventLog.findUnique({ where: { tenantId_idempotencyKey: {
    tenantId: input.tenantId, idempotencyKey } }, select: { id: true } });
  if (!event) {
    const id = await recordAudit(db, { tenantId: input.tenantId,
      operationKey: batch.operationKey, recordType: "decision", recordId: decisionId,
      scope: input.scope, eventType: "knowledge.decision_evidence_attached",
      actorId: actorId(claim.value.principal),
      payload });
    event = { id };
    await bumpOrQueue(db, { tenantId: input.tenantId, operationKey: batch.operationKey,
      scope: input.scope, eventId: id, eventType: "knowledge.decision_evidence_attached",
      actorId: actorId(claim.value.principal), recordType: "decision", recordId: decisionId }, batch);
  }
  await db.eventLink.createMany({ data: [{ id: randomUUID(), tenantId: input.tenantId,
    eventId: event.id, linkType: "evidence", targetRef: sourceRef,
    metadataJson: { extractedId: input.id, title: input.title,
      rationale: input.rationale ?? null }, createdAt: continuityNow() }], skipDuplicates: true });
  const result: CommitResult = { id: decisionId, revision: decision.revision,
    changed: false, alreadyApplied: false };
  await writeOperationReceipt(db, { createdAt: continuityNow(), tenantId: input.tenantId,
    operationKey, principalType: claim.value.principal.kind,
    principalId: actorId(claim.value.principal), action: "decision.attachEvidence",
    targetType: "decision", targetId: decisionId, payloadHash: claim.value.payloadHash,
    resultJson: result });
  return result;
}

async function deletedClaimGeneration(db: Prisma.TransactionClient,
  claim: ExtractedClaimInput): Promise<number | null> {
  const { tenantId, id } = claim.value;
  if (claim.kind === "fact") {
    const latest = await db.factRevision.findFirst({ where: { tenantId, factId: id },
      orderBy: { captureSeq: "desc" }, select: { captureSeq: true, captureKind: true } });
    return latest?.captureKind === "delete" ? latest.captureSeq : null;
  }
  if (claim.kind === "decision") {
    const latest = await db.decisionRevision.findFirst({ where: { tenantId, decisionId: id },
      orderBy: { revision: "desc" }, select: { revision: true, captureKind: true } });
    return latest?.captureKind === "delete" ? latest.revision : null;
  }
  if (claim.kind === "task") {
    const latest = await db.taskRevision.findFirst({ where: { tenantId, taskId: id },
      orderBy: { captureSeq: "desc" }, select: { captureSeq: true, captureKind: true } });
    return latest?.captureKind === "delete" ? latest.captureSeq : null;
  }
  const latest = await db.conventionRevision.findFirst({ where: { tenantId,
    conventionId: id }, orderBy: { captureSeq: "desc" },
  select: { captureSeq: true, captureKind: true } });
  return latest?.captureKind === "delete" ? latest.captureSeq : null;
}

async function wasExtractedConventionMoved(db: Prisma.TransactionClient,
  input: Omit<ProjectedConventionInput, "principal" | "operationKey">): Promise<boolean> {
  const byId = await db.convention.findUnique({ where: { id: input.id },
    select: { tenantId: true, scopeType: true, scopeId: true } });
  if (byId && byId.tenantId === input.tenantId
    && byId.scopeType === input.scope.scopeType && byId.scopeId === input.scope.scopeId) return false;
  const original = await db.conventionRevision.findFirst({ where: {
    tenantId: input.tenantId, conventionId: input.id,
    scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    key: input.key }, select: { captureSeq: true } });
  if (!original) return false;
  if (byId) return true;
  return movedAfterLastDelete(db, "convention", input.tenantId, input.id, input.scope);
}

async function wasExtractedRecordMoved(db: Prisma.TransactionClient,
  claim: ExtractedClaimInput, current: { scopeType: string; scopeId: string;
    projectId: string | null } | null): Promise<boolean> {
  if (claim.kind === "convention") return false;
  const input = claim.value;
  if (current && equalScope({ scopeType: current.scopeType as Scope["scopeType"],
    scopeId: current.scopeId, projectId: current.projectId }, input.scope)) return false;
  const origin = { tenantId: input.tenantId, scopeType: input.scope.scopeType,
    scopeId: input.scope.scopeId };
  const original = claim.kind === "fact"
    ? await db.factRevision.findFirst({ where: { ...origin, factId: input.id,
      key: claim.value.key }, select: { captureSeq: true } })
    : claim.kind === "decision"
      ? await db.decisionRevision.findFirst({ where: { ...origin, decisionId: input.id,
        title: claim.value.title }, select: { revision: true } })
      : await db.taskRevision.findFirst({ where: { ...origin, taskId: input.id,
        title: claim.value.title }, select: { captureSeq: true } });
  if (!original) return false;
  if (current) return true;
  return movedAfterLastDelete(db, claim.kind, input.tenantId, input.id, input.scope);
}

async function movedAfterLastDelete(db: Prisma.TransactionClient,
  kind: "fact" | "decision" | "task" | "convention", tenantId: string, id: string,
  origin: { scopeType: string; scopeId: string }): Promise<boolean> {
  const transferred = `knowledge.${kind}_transferred`;
  const latest = await db.eventLog.findFirst({ where: { tenantId, resourceType: kind, resourceId: id,
    OR: [{ eventType: transferred, scopeType: origin.scopeType, scopeId: origin.scopeId },
      { eventType: `knowledge.${kind}_deleted` }] },
  orderBy: [{ createdAt: "desc" }, { eventType: "desc" }], select: { eventType: true } });
  return latest?.eventType === transferred;
}

export async function prepareExtractedClaims(claims: ExtractedClaimInput[], principal: Principal,
  target: { tenantId: string; scope: Scope }, documentKey?: string): Promise<PreparedExtractedClaims> {
  const prepared: PreparedExtractedClaims["claims"] = [];
  const decisionIds = claims.filter((claim) => claim.kind === "decision")
    .map((claim) => claim.value.id);
  for (const claim of claims) {
    if (claim.value.tenantId !== target.tenantId || !equalScope(claim.value.scope, target.scope)) {
      throw new ContinuityWriteError("INVALID_SCOPE", "An extracted claim is outside its document scope");
    }
    const payloadHash = hash([documentKey ?? null, claim.kind, actorId(principal), claim.value]);
    const deletionGeneration = await deletedClaimGeneration(prisma, claim);
    if (principal.kind === "connection" && deletionGeneration !== null) continue;
    const key = deletionGeneration === null ? `extract:${payloadHash}`
      : `extract:${hash([payloadHash, deletionGeneration])}`;
    if (claim.kind === "fact") {
      const input = claim.value;
      const row = await prisma.fact.findUnique({ where: { tenantId_id: {
        tenantId: input.tenantId, id: input.id } }, select: { revision: true, validUntil: true,
          scopeType: true, scopeId: true, projectId: true } });
      if (await wasExtractedRecordMoved(prisma, claim, row)) continue;
      if (row?.validUntil && row.validUntil <= continuityNow()
        && equalScope({ scopeType: row.scopeType as Scope["scopeType"], scopeId: row.scopeId,
          projectId: row.projectId }, input.scope)) continue;
      const fact = { ...input, operationId: key, expectedRevision: row?.revision ?? 0 };
      const value = await prepare({ kind: "fact.upsert", operationKey: key,
        principal, fact, expectedRevision: fact.expectedRevision });
      value.payloadHash = payloadHash;
      prepared.push({ kind: "fact", value, original: claim, deletionGeneration });
    } else if (claim.kind === "decision") {
      const input = claim.value;
      const row = await prisma.decision.findUnique({ where: { tenantId_id: {
        tenantId: input.tenantId, id: input.id } }, select: { revision: true, status: true,
          rationale: true, scopeType: true, scopeId: true, projectId: true } });
      if (await wasExtractedRecordMoved(prisma, claim, row)) continue;
      if (row?.status === "archived" && equalScope({
        scopeType: row.scopeType as Scope["scopeType"], scopeId: row.scopeId,
        projectId: row.projectId }, input.scope)) continue;
      const value = await prepareRecord("decision",
        { ...input, status: row?.status ?? input.status,
          rationale: input.rationale ?? row?.rationale ?? undefined,
          operationId: key, expectedRevision: row?.revision ?? 0 }, principal);
      value.payloadHash = payloadHash;
      if (principal.kind !== "connection" && !row && deletionGeneration === null) {
        value.embedding = toVectorLiteral(await embedText(`${input.title} ${input.rationale ?? ""}`.trim()));
      }
      const scopeHash = principal.kind !== "connection" && !row && deletionGeneration === null
        ? await decisionScopeHash(prisma, input, decisionIds) : undefined;
      const similarDecisionId = principal.kind !== "connection" && !row && deletionGeneration === null
        ? await findSimilarDecision(prisma, input, value.embedding!) : undefined;
      prepared.push({ kind: "decision", value, original: claim, deletionGeneration,
        similarDecisionId, decisionScopeHash: scopeHash });
    } else if (claim.kind === "task") {
      const input = claim.value;
      const row = await prisma.task.findUnique({ where: { tenantId_id: {
        tenantId: input.tenantId, id: input.id } }, select: { id: true,
          scopeType: true, scopeId: true, projectId: true, title: true, sourceRef: true } });
      if (await wasExtractedRecordMoved(prisma, claim, row)) continue;
      if (row && equalScope({ scopeType: row.scopeType as Scope["scopeType"],
        scopeId: row.scopeId, projectId: row.projectId }, input.scope)
        && row.title === input.title && row.sourceRef === (input.sourceRef ?? null)) continue;
      const value = await prepareRecord("task",
        { ...input, operationId: key, expectedRevision: 0 }, principal);
      value.payloadHash = payloadHash;
      value.auditEventType = "knowledge.task_extracted";
      prepared.push({ kind: "task", value, original: claim, deletionGeneration });
    } else {
      const input = claim.value;
      const source = input.source ?? projectedConventionSource;
      if (await wasExtractedConventionMoved(prisma, input)) continue;
      if (principal.kind !== "connection") {
        const existing = await prisma.convention.findUnique({ where: {
          tenantId_scopeType_scopeId_key_source: { tenantId: input.tenantId,
            scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
            key: input.key, source }
        }, select: { archivedAt: true } });
        if (existing?.archivedAt) continue;
      }
      prepared.push({ kind: "convention", value: await prepareProjectedConvention({
        ...input, principal, operationKey: key
      }), original: claim, deletionGeneration });
    }
  }
  const deletedGenerations = prepared.filter((claim) => claim.deletionGeneration !== null)
    .map((claim) => [claim.kind, claim.original.value.id, claim.deletionGeneration]);
  const documentIdentity = [actorId(principal), documentKey ?? claims];
  return { operationKey: `extract-document:${hash(deletedGenerations.length === 0
    ? documentIdentity : [...documentIdentity, deletedGenerations])}`,
    principal, tenantId: target.tenantId, scope: target.scope, claims: prepared };
}

export type ConnectorClaimManifest = { facts: string[]; decisions: string[]; tasks: string[]; conventions: string[] };

export async function lockConnectorDocument(tx: Prisma.TransactionClient, input: {
  tenantId: string; connectionId: string; sourceRef: string;
}): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ tenant_id: string; status: string }>>`
    SELECT tenant_id, status FROM connections WHERE id = ${input.connectionId} FOR SHARE
  `;
  if (rows[0]?.tenant_id !== input.tenantId || rows[0]?.status !== "active") {
    throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The connection is no longer active");
  }
  const lock = hash([input.tenantId, input.connectionId, input.sourceRef]).slice(0, 15);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt(`0x${lock}`)})`;
}

export async function retireConnectorClaimsInTransaction(tx: Prisma.TransactionClient, input: {
  tenantId: string; connectionId: string; sourceRef: string; keep: ConnectorClaimManifest | null;
}, batch: ExtractedBatch): Promise<void> {
  await tagContinuityTransaction(tx);
  if (!input.keep) return;
  const { tenantId, connectionId, sourceRef, keep } = input;
  const storedBy = `connection:${connectionId}`;
  const scope: Scope = { scopeType: "org", scopeId: tenantId };
  const now = continuityNow();
  const audit = async (kind: string, id: string, key: string) => {
    const eventType = `knowledge.${kind}_archived`;
    const eventId = await recordAudit(tx, { tenantId, operationKey: batch.operationKey,
      recordType: kind, recordId: id, scope, eventType, actorId: storedBy,
      payload: { id, key, summary: `${kind} archived: source claim removed` } });
    batch.bumps.push({ tenantId, operationKey: batch.operationKey, scope, eventId, eventType,
      actorId: storedBy, recordType: kind, recordId: id });
  };
  const facts = await tx.fact.findMany({ where: { tenantId, sourceRef, storedBy,
    scopeType: "org", scopeId: tenantId,
    OR: [{ validUntil: null }, { validUntil: { gt: now } }] } });
  for (const fact of facts) {
    if (keep.facts.includes(fact.key)) continue;
    const changed = await tx.fact.updateMany({ where: { tenantId, id: fact.id,
      updatedAt: fact.updatedAt }, data: { validUntil: now, staleAt: now, archivedAt: now,
        revision: { increment: 1 }, updatedAt: now } });
    if (changed.count !== 1) throw new ContinuityWriteError("VERSION_CONFLICT", "Connector fact changed during retirement");
    const updated = await tx.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: fact.id } } });
    await setHistoryRevision(tx, tenantId, fact.id, updated.revision);
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "facts", sourceId: fact.id } });
    await closeOpenPossibleDuplicates(tx, { tenantId, factIds: [fact.id],
      status: "closed", actorId: storedBy, operationKey: batch.operationKey });
    await audit("fact", fact.id, fact.key);
  }
  const decisions = await tx.decision.findMany({ where: { tenantId, sourceRef, storedBy,
    scopeType: "org", scopeId: tenantId, status: { not: "archived" } } });
  for (const decision of decisions) {
    if (keep.decisions.includes(decision.title)) continue;
    const changed = await tx.decision.updateMany({ where: { tenantId, id: decision.id,
      revision: decision.revision, status: decision.status },
    data: { status: "archived", archivedFromStatus: decision.status } });
    if (changed.count !== 1) throw new ContinuityWriteError("VERSION_CONFLICT", "Connector decision changed during retirement");
    const updated = await tx.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decision.id } } });
    await tx.decisionRevision.update({ where: { tenantId_decisionId_revision: {
      tenantId, decisionId: decision.id, revision: updated.revision } }, data: { capturedAt: now } });
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "decisions", sourceId: decision.id } });
    await audit("decision", decision.id, decision.title);
  }
  const tasks = await tx.task.findMany({ where: { tenantId, sourceRef, storedBy,
    scopeType: "org", scopeId: tenantId, status: { not: "archived" } } });
  for (const task of tasks) {
    if (keep.tasks.includes(task.title)) continue;
    const changed = await tx.task.updateMany({ where: { tenantId, id: task.id,
      revision: task.revision, status: task.status }, data: { status: "archived",
        archivedFromStatus: task.status, revision: { increment: 1 }, updatedAt: now } });
    if (changed.count !== 1) throw new ContinuityWriteError("VERSION_CONFLICT", "Connector task changed during retirement");
    const latest = await tx.taskRevision.findFirstOrThrow({ where: { tenantId, taskId: task.id },
      orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
    await tx.taskRevision.update({ where: { tenantId_taskId_captureSeq: {
      tenantId, taskId: task.id, captureSeq: latest.captureSeq } }, data: { capturedAt: now } });
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "tasks", sourceId: task.id } });
    await audit("task", task.id, task.title);
  }
  const conventions = await tx.convention.findMany({ where: { tenantId, scopeType: "org",
    scopeId: tenantId, source: `${sourceRef}#connection=${connectionId}`,
    category: "ingested", archivedAt: null } });
  for (const convention of conventions) {
    if (keep.conventions.includes(convention.key)) continue;
    const changed = await tx.convention.updateMany({ where: { id: convention.id, tenantId,
      updatedAt: convention.updatedAt }, data: { archivedAt: now, updatedAt: now } });
    if (changed.count !== 1) throw new ContinuityWriteError("VERSION_CONFLICT", "Connector convention changed during retirement");
    const latest = await tx.conventionRevision.findFirstOrThrow({ where: { tenantId, conventionId: convention.id },
      orderBy: { captureSeq: "desc" }, select: { captureSeq: true } });
    await tx.conventionRevision.update({ where: { tenantId_conventionId_captureSeq: {
      tenantId, conventionId: convention.id, captureSeq: latest.captureSeq } }, data: { capturedAt: now } });
    await audit("convention", convention.id, convention.key);
  }
}

export async function flushExtractedBatch(tx: Prisma.TransactionClient, batch: ExtractedBatch): Promise<void> {
  const scopes = new Map<string, ScopeBumpInput>();
  for (const bump of batch.bumps) {
    const key = `${bump.tenantId}:${bump.scope.scopeType}:${bump.scope.scopeId}`;
    if (!scopes.has(key)
      || (bump.recordType === batch.anchorRecord?.recordType
        && bump.recordId === batch.anchorRecord?.recordId)) scopes.set(key, bump);
  }
  for (const bump of [...scopes.values()].sort((left, right) =>
    `${left.tenantId}:${left.scope.scopeType}:${left.scope.scopeId}`.localeCompare(
      `${right.tenantId}:${right.scope.scopeType}:${right.scope.scopeId}`))) {
    await bumpScope(tx, bump);
  }
}

export async function retireConnectorDocumentClaims(tx: Prisma.TransactionClient, input: {
  tenantId: string; connectionId: string; sourceRef: string; keep: ConnectorClaimManifest | null;
  operationKey: string;
}): Promise<void> {
  const batch: ExtractedBatch = { operationKey: input.operationKey, bumps: [] };
  await retireConnectorClaimsInTransaction(tx, input, batch);
  await flushExtractedBatch(tx, batch);
}

export type ConnectorRetirement = { tenantId: string; connectionId: string;
  sourceRef: string; keep: ConnectorClaimManifest | null };

export async function commitExtractedClaimsInBatch(prepared: PreparedExtractedClaims,
  db: Prisma.TransactionClient, batch: ExtractedBatch,
  retirement?: ConnectorRetirement): Promise<ExtractedClaimResult[]> {
  await tagContinuityTransaction(db);
  const results: ExtractedClaimResult[] = [];
  const committedDecisions: Array<{ id: string; embedding: string }> = [];
  const decisionIds = prepared.claims.filter((claim) => claim.kind === "decision")
    .map((claim) => claim.original.value.id);
  await authorizeWriteScope(db, prepared.principal, prepared.tenantId, prepared.scope);
  const locks: WriteLockKey[] = [];
  for (const claim of prepared.claims) {
    if (claim.kind === "fact") {
      for (const key of factLockKeys(claim.value)) {
        locks.push({ namespace: "continuity", tenantId: prepared.tenantId, key });
      }
    } else if (claim.kind === "convention") {
      const { input, observedId } = claim.value;
      const source = input.source ?? projectedConventionSource;
      for (const key of [`convention:key:${input.scope.scopeType}:${input.scope.scopeId}:${input.key}:${source}`,
        `convention:id:${observedId ?? input.id}`, `operation:${input.operationKey}`]) {
        locks.push({ namespace: "continuity", tenantId: prepared.tenantId, key });
      }
    } else {
      for (const key of [`${claim.kind}:id:${claim.value.input.id}`,
        `operation:${claim.value.operationKey}`,
        ...(claim.kind === "decision" ? [
          `decision:scope:${claim.value.input.scope.scopeType}:${claim.value.input.scope.scopeId}:${claim.value.input.scope.projectId ?? ""}`,
          ...(claim.similarDecisionId ? [`decision:id:${claim.similarDecisionId}`] : [])
        ] : [])]) {
        locks.push({ namespace: "continuity", tenantId: prepared.tenantId, key });
      }
    }
  }
  await lockPreparedKeys(db, locks);
  if (retirement) await retireConnectorClaimsInTransaction(db, retirement, batch);
  for (const claim of prepared.claims) {
    if (claim.original.kind !== claim.kind) {
      throw new ContinuityWriteError("INVALID_OPERATION", "The extracted claim type changed after preparation");
    }
    if (claim.original.kind === "convention") {
      if (await wasExtractedConventionMoved(db, claim.original.value)) continue;
      const current = await db.convention.findUnique({ where: { id: claim.original.value.id },
        select: { id: true } });
      if (!current) {
        const generation = await deletedClaimGeneration(db, claim.original);
        if (prepared.principal.kind === "connection" && generation !== null) continue;
        if (generation !== claim.deletionGeneration) {
          throw new ContinuityWriteError("STALE_PREPARE", "An extracted claim changed after preparation");
        }
      }
    } else {
      const { tenantId, id } = claim.original.value;
      const current = claim.original.kind === "fact"
        ? await db.fact.findUnique({ where: { tenantId_id: { tenantId, id } },
          select: { scopeType: true, scopeId: true, projectId: true } })
        : claim.original.kind === "decision"
          ? await db.decision.findUnique({ where: { tenantId_id: { tenantId, id } },
            select: { scopeType: true, scopeId: true, projectId: true } })
          : await db.task.findUnique({ where: { tenantId_id: { tenantId, id } },
            select: { scopeType: true, scopeId: true, projectId: true } });
      if (await wasExtractedRecordMoved(db, claim.original, current)) continue;
      if (!current) {
        const generation = await deletedClaimGeneration(db, claim.original);
        if (prepared.principal.kind === "connection" && generation !== null) continue;
        if (generation !== claim.deletionGeneration) {
          throw new ContinuityWriteError("STALE_PREPARE", "An extracted claim changed after preparation");
        }
      }
    }
    let result: CommitResult;
    if (claim.kind === "fact") result = await commit(claim.value, { tx: db, batch });
    else if (claim.kind === "convention") result = await commitProjectedConvention(claim.value, db, batch);
    else if (claim.kind === "decision" && claim.similarDecisionId !== undefined) {
      const input = claim.original.value;
      const receipt = await db.continuityOperation.findUnique({ where: {
        tenantId_operationKey: { tenantId: input.tenantId, operationKey: claim.value.operationKey }
      } });
      if (receipt) result = replayCommitReceipt(receipt, claim.value.payloadHash,
        "The extracted decision belongs to another payload");
      else {
        if (await decisionScopeHash(db, input, decisionIds) !== claim.decisionScopeHash) {
          throw new ContinuityWriteError("STALE_PREPARE", "The similar decision changed after preparation");
        }
        const sibling = claim.value.embedding && !claim.similarDecisionId
          ? committedDecisions.find((prior) => cosineSimilarity(prior.embedding,
            claim.value.embedding!) >= 0.92) : null;
        const similarId = claim.similarDecisionId ?? sibling?.id;
        result = similarId
          ? await attachSimilarDecisionEvidence(db, claim, similarId, batch)
          : await commitRecord(claim.value, db, batch);
      }
    } else result = await commitRecord(claim.value, db, batch);
    results.push({ ...result, kind: claim.kind, inputId: claim.original.value.id });
    if (claim.kind === "decision" && claim.value.embedding) {
      committedDecisions.push({ id: result.id, embedding: claim.value.embedding });
    }
  }
  return results;
}

export async function commitExtractedClaims(prepared: PreparedExtractedClaims,
  tx?: Prisma.TransactionClient, retirement?: ConnectorRetirement): Promise<ExtractedClaimResult[]> {
  const write = async (db: Prisma.TransactionClient) => {
    const batch: ExtractedBatch = { operationKey: prepared.operationKey, bumps: [] };
    const results = await commitExtractedClaimsInBatch(prepared, db, batch, retirement);
    await flushExtractedBatch(db, batch);
    return results;
  };
  return tx ? write(tx) : prisma.$transaction(write, { timeout: 60_000 });
}

export async function commitConnectorArtifactDocument(input: {
  tenantId: string;
  connectionId: string;
  sourceRef: string;
  artifact: { kind: "create"; prepared: PreparedArtifactCreate }
    | { kind: "update"; prepared: PreparedArtifactUpdate };
  chunks: ConnectorArtifactChunk[];
  claims?: PreparedExtractedClaims;
  retirementKeep?: (tx: Prisma.TransactionClient) => Promise<ConnectorClaimManifest | null>;
  commitDocument: (tx: Prisma.TransactionClient) => Promise<void>;
}): Promise<CommitResult> {
  const operation = input.artifact.prepared.operation;
  if (operation.tenantId !== input.tenantId
    || operation.principal.kind !== "connection"
    || operation.principal.connectionId !== input.connectionId
    || (input.claims && (input.claims.tenantId !== input.tenantId
      || actorId(input.claims.principal) !== actorId(operation.principal)))) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The connector document command has mismatched ownership");
  }
  return withRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        await lockConnectorDocument(tx, { tenantId: input.tenantId,
          connectionId: input.connectionId, sourceRef: input.sourceRef });
        const batch: ExtractedBatch = { operationKey: operation.operationKey, bumps: [],
          anchorRecord: { recordType: "artifact", recordId: operation.artifactId } };
        const result = input.artifact.kind === "create"
          ? await commitArtifactCreateInTransaction(input.artifact.prepared, tx, batch)
          : await commitArtifactUpdateInTransaction(input.artifact.prepared, tx, batch);
        if (result.alreadyApplied) return result;
        if (input.claims) {
          const keep = input.retirementKeep ? await input.retirementKeep(tx) : null;
          await commitExtractedClaimsInBatch(input.claims, tx, batch, {
            tenantId: input.tenantId, connectionId: input.connectionId,
            sourceRef: input.sourceRef, keep });
        }
        await input.commitDocument(tx);
        await flushExtractedBatch(tx, batch);
        return result;
      }, { timeout: 60_000, maxWait: 10_000 });
    }, "The connector document could not commit");
}

export async function commitUploadedArtifactDocument(input: {
  tenantId: string;
  userId: string;
  uploadId: string;
  sourceStorageKey: string;
  artifact: { kind: "create"; prepared: PreparedArtifactCreate }
    | { kind: "update"; prepared: PreparedArtifactUpdate };
  chunks: ConnectorArtifactChunk[];
  claims?: PreparedExtractedClaims;
}): Promise<boolean> {
  const operation = input.artifact.prepared.operation;
  const scope = input.artifact.kind === "create"
    ? input.artifact.prepared.operation.scope : input.artifact.prepared.scope;
  if (operation.tenantId !== input.tenantId
    || operation.principal.kind !== "user"
    || operation.principal.userId !== input.userId
    || (input.claims && (input.claims.tenantId !== input.tenantId
      || actorId(input.claims.principal) !== input.userId
      || !equalScope(input.claims.scope, scope)))) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The uploaded document command has mismatched ownership");
  }
  return withRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        await authorizeWriteScope(tx, operation.principal, input.tenantId, scope);
        const claimed = await tx.documentUpload.updateMany({ where: { id: input.uploadId,
          tenantId: input.tenantId, userId: input.userId,
          storageKey: input.sourceStorageKey, status: { not: "done" } },
        data: { status: "processing" } });
        if (claimed.count !== 1) {
          const upload = await tx.documentUpload.findUnique({ where: { id: input.uploadId } });
          if (upload?.status === "done" && upload.artifactId === operation.artifactId) return false;
          throw new ContinuityWriteError("UPLOAD_JOB_MISMATCH", "The upload changed during processing");
        }
        const batch: ExtractedBatch = { operationKey: operation.operationKey, bumps: [],
          anchorRecord: { recordType: "artifact", recordId: operation.artifactId } };
        const result = input.artifact.kind === "create"
          ? await commitArtifactCreateInTransaction(input.artifact.prepared, tx, batch)
          : await commitArtifactUpdateInTransaction(input.artifact.prepared, tx, batch);
        if (result.alreadyApplied) {
          throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The upload receipt exists without its completed upload");
        }
        if (input.claims) await commitExtractedClaimsInBatch(input.claims, tx, batch);
        await tx.documentUpload.update({ where: { id: input.uploadId }, data: {
          status: "done", artifactId: operation.artifactId, errorMessage: null } });
        await flushExtractedBatch(tx, batch);
        return true;
      }, { timeout: 60_000, maxWait: 10_000 });
    }, "The uploaded document could not commit");
}

export async function commitConnectorDocumentRetirement(input: {
  tenantId: string;
  connectionId: string;
  sourceRef: string;
  documentId: string;
  artifactId: string;
  expectedSyncedAt: Date;
  operationKey: string;
  preparedArtifact?: PreparedArtifactDelete;
  keep: (tx: Prisma.TransactionClient) => Promise<ConnectorClaimManifest | null>;
}): Promise<boolean> {
  if (input.preparedArtifact && (input.preparedArtifact.operation.tenantId !== input.tenantId
    || input.preparedArtifact.operation.artifactId !== input.artifactId
    || input.preparedArtifact.operation.operationKey !== input.operationKey
    || input.preparedArtifact.operation.principal.kind !== "connection"
    || input.preparedArtifact.operation.principal.connectionId !== input.connectionId)) {
    throw new ContinuityWriteError("INVALID_SCOPE", "The connector retirement has mismatched ownership");
  }
  return withRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        await lockConnectorDocument(tx, { tenantId: input.tenantId,
          connectionId: input.connectionId, sourceRef: input.sourceRef });
        const document = await tx.syncedDocument.findUnique({ where: { id: input.documentId } });
        if (!document || document.deletedAt !== null) return false;
        if (document.tenantId !== input.tenantId || document.artifactId !== input.artifactId
          || document.syncedAt.getTime() !== input.expectedSyncedAt.getTime()) {
          throw new ContinuityWriteError("VERSION_CONFLICT", "The connector document changed during retirement");
        }
        const batch: ExtractedBatch = { operationKey: input.operationKey, bumps: [] };
        if (input.preparedArtifact) {
          const artifact = await tx.artifact.findUnique({ where: { tenantId_id: {
            tenantId: input.tenantId, id: input.artifactId } } });
          if (artifact?.storedBy === `connection:${input.connectionId}`) {
            await commitArtifactDeleteInTransaction(input.preparedArtifact, tx, batch);
            batch.anchorRecord = { recordType: "artifact", recordId: input.artifactId };
          }
        }
        const keep = await input.keep(tx);
        await retireConnectorClaimsInTransaction(tx, { tenantId: input.tenantId,
          connectionId: input.connectionId, sourceRef: input.sourceRef, keep }, batch);
        const changed = await tx.syncedDocument.updateMany({ where: { id: input.documentId,
          tenantId: input.tenantId, artifactId: input.artifactId,
          syncedAt: input.expectedSyncedAt, deletedAt: null },
        data: { deletedAt: continuityNow() } });
        if (changed.count !== 1) {
          throw new ContinuityWriteError("VERSION_CONFLICT", "The connector document changed during retirement");
        }
        await flushExtractedBatch(tx, batch);
        return true;
      }, { timeout: 60_000, maxWait: 10_000 });
    }, "The connector retirement could not commit");
}
