import { ExtractedBatch, bumpOrQueue, recordAudit } from "./core/audit.js";
import { connectorDeletionFingerprint } from "./core/claim-origin.js";
import { ContinuityWriteError } from "./core/errors.js";
import { hash } from "./core/hash.js";
import { lockRecords } from "./core/locks.js";
import { Principal, Scope, actorId, authorizeScope, equalScope, scopeOf } from "./core/principals.js";
import { replayCommitReceipt, writeOperationReceipt } from "./core/receipts.js";
import { withRetry } from "./core/retry.js";
import { queueVectorIndex } from "./vector-outbox.js";
import { closeOpenPossibleDuplicates } from "./possible-duplicates.js";
import { continuityNow } from "./clock.js";
import { FactWrite, FactWriteSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export type FactInput = FactWrite & { scope: Scope };

export type BaseOperation = { operationKey: string; principal: Principal };

export type FactOperation =
  | (BaseOperation & { kind: "fact.create" | "fact.update" | "fact.upsert"; fact: FactInput; expectedRevision?: number; receiptIntent?: unknown })
  | (BaseOperation & { kind: "fact.duplicate"; fact: FactInput; sourceFactId: string; sourceExpectedRevision: number })
  | (BaseOperation & { kind: "fact.archive" | "fact.restore"; tenantId: string; factId: string; expectedRevision: number })
  | (BaseOperation & { kind: "fact.delete"; tenantId: string; factId: string; expectedRevision: number });

export type FactRow = NonNullable<Awaited<ReturnType<typeof prisma.fact.findUnique>>>;

export type PreparedFact = {
  operation: FactOperation;
  tenantId: string;
  factId: string;
  payloadHash: string;
  observedHash: string | null;
  observedRevision: number | null;
  observedScope: Scope | null;
  sourceHash: string | null;
  candidateIds: string[];
  useReceipt?: boolean;
};

export type CommitResult = { id: string; revision: number; changed: boolean; alreadyApplied: boolean };

export type CommitStep = "afterPrincipalLock" | "beforeRow" | "afterRow" | "afterAudit" | "afterReceipt";

export type CommitOptions = {
  tx?: Prisma.TransactionClient;
  onStep?: (step: CommitStep) => void | Promise<void>;
  onLock?: (key: string) => void;
  batch?: ExtractedBatch;
};

export function rowHash(row: FactRow | null): string | null {
  if (!row) return null;
  return hash([
    row.id, row.tenantId, row.revision, row.key, row.valueJson,
    row.confidence?.toString() ?? null, row.sourceRef, row.category,
    row.memoryTier, row.projectId, row.validFrom?.toISOString() ?? null,
    row.validUntil?.toISOString() ?? null, row.archivedAt?.toISOString() ?? null,
    row.supersedesFactId,
    row.linkedFactId, row.linkKind, row.storedBy, row.sessionRef,
    row.scopeType, row.scopeId, row.agentId
  ]);
}

export function target(operation: FactOperation): { tenantId: string; factId: string } {
  return "fact" in operation
    ? { tenantId: operation.fact.tenantId, factId: operation.fact.id }
    : { tenantId: operation.tenantId, factId: operation.factId };
}

export function destination(operation: FactOperation, observed: Scope | null): Scope | null {
  if ("fact" in operation) return operation.fact.scope;
  return observed;
}

export async function prepare(operation: FactOperation): Promise<PreparedFact> {
  if (!operation.operationKey || operation.operationKey.length > 255) {
    throw new ContinuityWriteError("INVALID_OPERATION", "A bounded operation key is required");
  }
  if ("fact" in operation) {
    const parsed = FactWriteSchema.parse(operation.fact);
    if (!parsed.scope?.scopeId) {
      throw new ContinuityWriteError("INVALID_SCOPE", "A fact scope is required");
    }
    operation = { ...operation, fact: parsed as FactInput };
  }
  const { tenantId, factId } = target(operation);
  const row = await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: factId } } });
  const deletedScope = !row && operation.kind === "fact.delete"
    ? await prisma.factRevision.findFirst({ where: { tenantId, factId },
      orderBy: { captureSeq: "desc" },
      select: { scopeType: true, scopeId: true, projectId: true } }) : null;
  if (operation.kind !== "fact.create" && operation.kind !== "fact.upsert" && operation.kind !== "fact.duplicate"
    && (operation.expectedRevision === undefined || !row || row.revision !== operation.expectedRevision)) {
    const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId, operationKey: operation.operationKey } }, select: { targetId: true } });
    if (!receipt) throw new ContinuityWriteError("VERSION_CONFLICT", "The fact revision is unavailable or stale");
    if (receipt.targetId !== factId) {
      throw new ContinuityWriteError("IDEMPOTENCY_CONFLICT", "The operation key belongs to another fact");
    }
  }
  const source = operation.kind === "fact.duplicate"
    ? await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: operation.sourceFactId } } }) : null;
  if (operation.kind === "fact.duplicate"
    && (operation.sourceFactId === factId || !source
      || source.revision !== operation.sourceExpectedRevision
      || !equalScope(scopeOf(source), operation.fact.scope))) {
    const receipt = await prisma.continuityOperation.findUnique({ where: { tenantId_operationKey: {
      tenantId, operationKey: operation.operationKey } }, select: { operationKey: true } });
    if (!receipt) throw new ContinuityWriteError("VERSION_CONFLICT", "The duplicate source revision is stale");
  }
  const candidateIds = new Set<string>();
  if (row?.supersedesFactId) candidateIds.add(row.supersedesFactId);
  if (row?.linkedFactId) candidateIds.add(row.linkedFactId);
  if (operation.kind === "fact.delete") {
    const incoming = await prisma.fact.findMany({ where: { tenantId, id: { not: factId },
      OR: [{ supersedesFactId: factId }, { linkedFactId: factId }] }, select: { id: true } });
    for (const candidate of incoming) candidateIds.add(candidate.id);
  }
  if ("fact" in operation) {
    if (operation.fact.supersedesFactId) candidateIds.add(operation.fact.supersedesFactId);
    if (operation.fact.linkedFactId) candidateIds.add(operation.fact.linkedFactId);
    const valueChangingUpdate = operation.kind === "fact.update" && row
      && !isDeepStrictEqual(row.valueJson, operation.fact.valueJson);
    if (operation.kind === "fact.upsert" || valueChangingUpdate) {
      const scope = operation.fact.scope;
      const now = continuityNow();
      const exact = await prisma.fact.findMany({ where: { tenantId,
        key: operation.fact.key, scopeType: scope.scopeType, scopeId: scope.scopeId,
        projectId: scope.projectId ?? null, archivedAt: null,
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }] },
      select: { id: true } });
      for (const candidate of exact) candidateIds.add(candidate.id);
    }
  }
  return {
    operation, tenantId, factId,
    payloadHash: operation.kind === "fact.update" && operation.receiptIntent !== undefined
      ? hash(operation.receiptIntent)
      : operation.kind === "fact.duplicate"
      ? hash([operation.kind, tenantId, factId, operation.sourceFactId, actorId(operation.principal)])
      : hash(operation),
    observedHash: rowHash(row), observedRevision: row?.revision ?? null,
    observedScope: row ? scopeOf(row) : deletedScope ? scopeOf(deletedScope) : null,
    sourceHash: rowHash(source), candidateIds: [...candidateIds].sort()
  };
}

export async function authorize(tx: Prisma.TransactionClient, prepared: PreparedFact): Promise<void> {
  return authorizeScope(tx, prepared.operation.principal, prepared.tenantId,
    destination(prepared.operation, prepared.observedScope), prepared.observedScope);
}

export async function setHistoryRevision(tx: Prisma.TransactionClient, tenantId: string, factId: string, revision: number): Promise<void> {
  const last = await tx.factRevision.findFirst({
    where: { tenantId, factId }, orderBy: { captureSeq: "desc" }, select: { captureSeq: true }
  });
  if (!last) throw new ContinuityWriteError("HISTORY_MISSING", "The fact history trigger did not run");
  await tx.factRevision.update({
    where: { tenantId_factId_captureSeq: { tenantId, factId, captureSeq: last.captureSeq } },
    data: { factRevision: revision, capturedAt: continuityNow() }
  });
}

export async function nextRevision(tx: Prisma.TransactionClient, tenantId: string, factId: string): Promise<number> {
  const rows = await tx.factRevision.findMany({
    where: { tenantId, factId }, select: { captureSeq: true, factRevision: true }
  });
  return Math.max(0, ...rows.flatMap((row) => [row.captureSeq, row.factRevision ?? 0])) + 1;
}

export async function findSimilarFact(tx: Prisma.TransactionClient, fact: FactInput, embedding: string,
  principal: Principal): Promise<{
  id: string; similarity: number; confidence: number | null;
} | null> {
  const now = continuityNow();
  const scope = fact.scope;
  const connectorOnly = principal.kind === "connection";
  const exact = await tx.fact.findFirst({
    where: {
      tenantId: fact.tenantId, key: fact.key, scopeType: scope.scopeType,
      scopeId: scope.scopeId, projectId: scope.projectId ?? null,
      ...(connectorOnly ? { storedBy: { startsWith: "connection:" } } : {}),
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
        ...(fact.confidence == null ? [] : [{ OR: [{ confidence: null }, { confidence: { lte: fact.confidence } }] }])
      ]
    }, select: { id: true, confidence: true }, orderBy: { createdAt: "desc" }
  });
  if (exact) return { id: exact.id, similarity: 1, confidence: exact.confidence?.toNumber() ?? null };
  const rows = await tx.$queryRaw<Array<{ sourceId: string; similarity: number; confidence: number | null }>>`
    SELECT vr.source_id AS "sourceId", 1 - (vr.embedding <=> ${embedding}::vector) AS similarity,
      f.confidence AS confidence
    FROM vector_records vr
    JOIN facts f ON f.tenant_id = vr.tenant_id AND f.id = vr.source_id
    WHERE vr.tenant_id = ${fact.tenantId} AND vr.source_table = 'facts'
      AND vr.embedding IS NOT NULL
      AND f.scope_type = ${scope.scopeType} AND f.scope_id = ${scope.scopeId}
      AND f.project_id IS NOT DISTINCT FROM ${scope.projectId ?? null}::text
      AND (f.valid_from IS NULL OR f.valid_from <= ${now})
      AND (f.valid_until IS NULL OR f.valid_until > ${now})
      AND (${connectorOnly} = false OR f.stored_by LIKE 'connection:%')
    ORDER BY vr.embedding <=> ${embedding}::vector
    LIMIT 1
  `;
  const best = rows[0];
  const similarity = Number(best?.similarity);
  return best && Number.isFinite(similarity) && similarity >= 0.92
    ? { id: best.sourceId, similarity, confidence: best.confidence == null ? null : Number(best.confidence) }
    : null;
}

export function isSameFact(row: FactRow, fact: FactInput): boolean {
  return row.key === fact.key && isDeepStrictEqual(row.valueJson, fact.valueJson)
    && (row.confidence?.toNumber() ?? null) === (fact.confidence ?? null)
    && row.sourceRef === (fact.sourceRef ?? null)
    && row.category === (fact.category ?? null)
    && row.memoryTier === (fact.memoryTier ?? "user")
    && (row.validFrom?.toISOString() ?? null) === (fact.validFrom ? new Date(fact.validFrom).toISOString() : null)
    && (row.validUntil?.toISOString() ?? null) === (fact.validUntil ? new Date(fact.validUntil).toISOString() : null)
    && row.supersedesFactId === (fact.supersedesFactId ?? null)
    && row.linkedFactId === (fact.linkedFactId ?? null)
    && row.linkKind === (fact.linkKind ?? null)
    && row.sessionRef === (fact.sessionRef ?? null)
    && row.agentId === (fact.agentId ?? null);
}

export type Audit = { scope: Scope; eventId: string; eventType: string; targeted: boolean };

export async function commitInTransaction(tx: Prisma.TransactionClient, prepared: PreparedFact, options: CommitOptions): Promise<CommitResult> {
  const { operation, tenantId, factId } = prepared;
  const operationKey = operation.operationKey;
  const auditOperationKey = options.batch?.operationKey ?? operationKey;
  await authorize(tx, prepared);
  await options.onStep?.("afterPrincipalLock");
  if (operation.principal.kind === "connection") {
    const documentKey = "fact" in operation ? operation.fact.sourceRef ?? factId : factId;
    const lock = hash([tenantId, operation.principal.connectionId, documentKey]).slice(0, 15);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt(`0x${lock}`)})`;
  }
  await lockRecords(tx, prepared, options);
  const receipt = prepared.useReceipt === false ? null : await tx.continuityOperation.findUnique({
    where: { tenantId_operationKey: { tenantId, operationKey } }
  });
  if (receipt) {
    return replayCommitReceipt(receipt, prepared.payloadHash, "The operation key belongs to another payload");
  }
  for (const id of [...new Set([factId, operation.kind === "fact.duplicate"
    ? operation.sourceFactId : null, ...prepared.candidateIds].filter((value): value is string => Boolean(value)))].sort()) {
    await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
  }
  if (operation.kind === "fact.duplicate") {
    await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId}
      AND id = ${operation.sourceFactId} FOR SHARE`;
    const source = await tx.fact.findUnique({ where: { tenantId_id: {
      tenantId, id: operation.sourceFactId } } });
    if (!source || rowHash(source) !== prepared.sourceHash
      || source.revision !== operation.sourceExpectedRevision
      || !equalScope(scopeOf(source), operation.fact.scope)) {
      throw new ContinuityWriteError("STALE_PREPARE", "The duplicate source changed after preparation");
    }
  }
  const row = await tx.fact.findUnique({ where: { tenantId_id: { tenantId, id: factId } } });
  if (rowHash(row) !== prepared.observedHash || (row?.revision ?? null) !== prepared.observedRevision) {
    throw new ContinuityWriteError("STALE_PREPARE", "The fact changed after preparation");
  }
  if (!row && "expectedRevision" in operation && operation.expectedRevision != null
    && operation.expectedRevision !== 0) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The fact does not have that revision");
  }
  if (row && operation.principal.kind === "connection"
    && row.storedBy !== `connection:${operation.principal.connectionId}`) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "A human or another connection owns the fact");
  }
  if ((operation.kind === "fact.create" || operation.kind === "fact.duplicate") && row) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The fact id already exists");
  }
  if (operation.kind !== "fact.create" && operation.kind !== "fact.duplicate"
    && !(operation.kind === "fact.upsert" && (!row || operation.expectedRevision === undefined))
    && (!row || row.revision !== operation.expectedRevision)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "The fact revision is stale");
  }
  const scope = destination(operation, prepared.observedScope)!;
  if (row && !equalScope(scopeOf(row), scope)) {
    throw new ContinuityWriteError("VERSION_CONFLICT", "A fact scope can change only through transfer");
  }
  const actor = actorId(operation.principal);
  let revision = row?.revision ?? 0;
  let changed = true;
  const audits: Audit[] = [];
  await options.onStep?.("beforeRow");
  if (operation.kind === "fact.create" || operation.kind === "fact.update"
    || operation.kind === "fact.upsert" || operation.kind === "fact.duplicate") {
    let fact = operation.fact;
    if (row && fact.supersedesFactId === undefined && fact.linkedFactId === undefined
      && fact.linkKind === undefined) {
      fact = { ...fact, supersedesFactId: row.supersedesFactId ?? undefined,
        linkedFactId: row.linkedFactId ?? undefined,
        linkKind: row.linkKind as FactInput["linkKind"] ?? undefined };
    }
    if (row?.sourceRef && fact.sourceRef === undefined) fact = { ...fact, sourceRef: row.sourceRef };
    if (fact.linkedFactId && fact.linkKind === "supersedes" && !fact.supersedesFactId) {
      fact = { ...fact, supersedesFactId: fact.linkedFactId };
    }
    let sameKeyIds: string[] = [];
    if ((operation.kind === "fact.update" || operation.kind === "fact.upsert")
      && (!row || !isDeepStrictEqual(row.valueJson, fact.valueJson))) {
      const now = continuityNow();
      const candidates = await tx.fact.findMany({ where: { tenantId, id: { not: factId },
        key: fact.key, scopeType: scope.scopeType, scopeId: scope.scopeId,
        projectId: scope.projectId ?? null, archivedAt: null,
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }] },
      select: { id: true, storedBy: true },
      orderBy: [{ createdOrder: "desc" }, { id: "asc" }] });
      for (const candidate of candidates) {
        if (!prepared.candidateIds.includes(candidate.id)) {
          throw new ContinuityWriteError("STALE_PREPARE", "A same-key fact appeared after preparation");
        }
        if (operation.principal.kind === "connection" && !candidate.storedBy?.startsWith("connection:")) {
          if (!row) {
            throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
              "A connection cannot supersede a human fact");
          }
        }
      }
      sameKeyIds = candidates.filter((candidate) => operation.principal.kind !== "connection"
        || candidate.storedBy?.startsWith("connection:")).map((candidate) => candidate.id);
    }
    let skipped = operation.kind === "fact.upsert" && fact.conflictStrategy === "skip_if_similar"
      && sameKeyIds.length > 0;
    if (operation.kind === "fact.upsert" && fact.conflictStrategy !== "always_insert" && !fact.supersedesFactId) {
      const now = continuityNow();
      if (operation.principal.kind === "connection" && !row) {
        const human = await tx.fact.findFirst({ where: {
          tenantId, key: fact.key, scopeType: scope.scopeType, scopeId: scope.scopeId,
          projectId: scope.projectId ?? null,
          OR: [{ storedBy: null }, { storedBy: { not: { startsWith: "connection:" } } }],
          AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
            { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }]
        }, select: { id: true } });
        if (human) {
          throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT",
            "A connection cannot supersede a human fact");
        }
      }
      if (fact.confidence != null) {
        const dominant = await tx.fact.findFirst({ where: {
          tenantId, key: fact.key, id: { not: factId },
          scopeType: scope.scopeType, scopeId: scope.scopeId, projectId: scope.projectId ?? null,
          ...(operation.principal.kind === "connection"
            ? { storedBy: { startsWith: "connection:" } } : {}),
          confidence: { gt: fact.confidence },
          AND: [
            { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
            { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }
          ]
        }, select: { id: true } });
        skipped ||= Boolean(dominant);
      }
    }
    if (!skipped && sameKeyIds.length > 0 && !operation.fact.supersedesFactId) {
      const replaceInheritedLink = operation.fact.linkedFactId === undefined
        && operation.fact.linkKind === undefined
        && (fact.linkedFactId == null
          || (fact.linkKind === "supersedes" && fact.linkedFactId === row?.supersedesFactId));
      fact = { ...fact, supersedesFactId: sameKeyIds[0],
        linkedFactId: replaceInheritedLink ? sameKeyIds[0] : fact.linkedFactId,
        linkKind: replaceInheritedLink ? "supersedes" : fact.linkKind };
    }
    if (skipped || (row && isSameFact(row, fact))) {
      changed = false;
    } else {
      if (operation.kind === "fact.upsert" && row && operation.expectedRevision === undefined) {
        throw new ContinuityWriteError("VERSION_CONFLICT", "The fact revision is required to change an existing fact");
      }
      if (row?.validUntil && row.validUntil <= continuityNow()) {
        throw new ContinuityWriteError("STALE_FACT_WRITE", "An expired fact id cannot be changed");
      }
      const supersededId = fact.supersedesFactId;
      const newlySupersededId = supersededId && supersededId !== row?.supersedesFactId
        ? supersededId : undefined;
      for (const linkedId of new Set([supersededId, fact.linkedFactId].filter((id): id is string => Boolean(id)))) {
        if (linkedId !== factId) {
          if (!prepared.candidateIds.includes(linkedId)) {
            throw new ContinuityWriteError("STALE_PREPARE", "The linked fact changed after preparation");
          }
          const linked = await tx.fact.findUnique({ where: { tenantId_id: { tenantId, id: linkedId } } });
          if (!linked || !equalScope(scopeOf(linked), scope)) {
            throw new ContinuityWriteError("FACT_LINK_SCOPE_CONFLICT", "The linked fact is outside the scope");
          }
          if (linkedId === newlySupersededId && linked.validUntil && linked.validUntil <= continuityNow()) {
            throw new ContinuityWriteError("STALE_FACT_WRITE", "An expired fact cannot be superseded again");
          }
          if (linkedId === newlySupersededId && operation.principal.kind === "connection"
            && !linked.storedBy?.startsWith("connection:")) {
            throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "A connection cannot supersede a human fact");
          }
        } else {
          throw new ContinuityWriteError("FACT_LINK_SCOPE_CONFLICT", "A fact cannot link to itself");
        }
      }
      revision = row ? row.revision + 1 : await nextRevision(tx, tenantId, factId);
      const values = {
        key: fact.key, valueJson: fact.valueJson as Prisma.InputJsonValue,
        confidence: fact.confidence ?? null, sourceRef: fact.sourceRef ?? null,
        category: fact.category ?? null, memoryTier: fact.memoryTier ?? "user",
        scopeType: scope.scopeType, scopeId: scope.scopeId,
        projectId: scope.projectId ?? null,
        validFrom: fact.validFrom ? new Date(fact.validFrom) : null,
        validUntil: fact.validUntil ? new Date(fact.validUntil)
          : fact.memoryTier === "session" ? new Date(continuityNow().getTime() + 24 * 60 * 60 * 1000) : null,
        supersedesFactId: fact.supersedesFactId ?? null,
        linkedFactId: fact.linkedFactId ?? null, linkKind: fact.linkKind ?? null,
        storedBy: actor, sessionRef: fact.sessionRef ?? null, agentId: fact.agentId ?? null,
        revision, updatedAt: continuityNow()
      };
      if (row) {
        await tx.fact.update({ where: { tenantId_id: { tenantId, id: factId } }, data: values });
      } else {
        await tx.fact.create({ data: { id: factId, tenantId, createdAt: continuityNow(), ...values } });
      }
      await setHistoryRevision(tx, tenantId, factId, revision);
      const supersededIds = [...new Set([newlySupersededId, ...sameKeyIds]
        .filter((id): id is string => Boolean(id)))].sort();
      for (const supersededId of supersededIds) {
        const old = await tx.fact.update({
          where: { tenantId_id: { tenantId, id: supersededId } },
          data: { validUntil: values.validFrom ?? new Date(continuityNow().getTime() - 1000),
            revision: { increment: 1 }, updatedAt: continuityNow() }
        });
        await setHistoryRevision(tx, tenantId, supersededId, old.revision);
        await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "facts", sourceId: supersededId } });
        const oldEventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: "fact",
          recordId: supersededId, scope, eventType: "knowledge.fact_superseded", actorId: actor,
          payload: { id: supersededId, supersededBy: factId } });
        audits.push({ scope, eventId: oldEventId, eventType: "knowledge.fact_superseded", targeted: false });
      }
      await closeOpenPossibleDuplicates(tx, { tenantId, factIds: supersededIds,
        status: "superseded", actorId: actor, operationKey: auditOperationKey });
      if (row) await closeOpenPossibleDuplicates(tx, { tenantId, factIds: [factId],
        status: "closed", actorId: actor, operationKey: auditOperationKey });
      if (row) await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "facts", sourceId: factId } });
      await queueVectorIndex(tx, { tenantId, kind: "fact", id: factId, revision,
        similarityStrategy: operation.kind === "fact.upsert" && !fact.supersedesFactId
          && fact.conflictStrategy !== "always_insert"
          ? fact.conflictStrategy === "skip_if_similar" ? "skip_if_similar" : "auto" : undefined });
      const eventType = row ? "knowledge.fact_updated" : "knowledge.fact_created";
      const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: "fact",
        recordId: factId, scope, eventType, actorId: actor, payload: { id: factId, key: fact.key } });
      audits.push({ scope, eventId, eventType, targeted: true });
    }
  } else if (operation.kind === "fact.archive" || operation.kind === "fact.restore") {
    if (row!.archivedAt === null && row!.validUntil !== null && row!.validUntil <= continuityNow()) {
      throw new ContinuityWriteError("INVALID_OPERATION", operation.kind === "fact.restore"
        ? "Only an archived fact can be restored" : "An expired fact cannot be archived");
    }
    const shouldChange = operation.kind === "fact.archive"
      ? row!.archivedAt === null : row!.archivedAt !== null;
    if (!shouldChange) changed = false;
    else {
      revision = row!.revision + 1;
      await tx.fact.update({ where: { tenantId_id: { tenantId, id: factId } }, data: {
        validUntil: operation.kind === "fact.archive" ? continuityNow() : null,
        archivedAt: operation.kind === "fact.archive" ? continuityNow() : null,
        staleAt: operation.kind === "fact.restore" ? null : row!.staleAt,
        storedBy: actor, revision, updatedAt: continuityNow()
      } });
      if (operation.kind === "fact.archive") await closeOpenPossibleDuplicates(tx,
        { tenantId, factIds: [factId], status: "closed", actorId: actor,
          operationKey: auditOperationKey });
      await setHistoryRevision(tx, tenantId, factId, revision);
      if (operation.kind === "fact.archive") {
        await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "facts", sourceId: factId } });
      } else {
        await queueVectorIndex(tx, { tenantId, kind: "fact", id: factId, revision });
      }
      const eventType = operation.kind === "fact.archive" ? "knowledge.fact_archived" : "knowledge.fact_restored";
      const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
        recordType: "fact", recordId: factId, scope, eventType, actorId: actor,
        payload: { id: factId, key: row!.key } });
      audits.push({ scope, eventId, eventType, targeted: true });
    }
  } else if (operation.kind === "fact.delete") {
    const fingerprint = await connectorDeletionFingerprint(tx, "fact", tenantId, factId);
    const deletingIds = new Set([factId]);
    for (const key of options.batch?.deletingFactIds ?? []) {
      if (key.startsWith(`${tenantId}:`)) deletingIds.add(key.slice(tenantId.length + 1));
    }
    const incoming = await tx.fact.findMany({ where: { tenantId, id: { not: factId },
      OR: [{ supersedesFactId: factId }, { linkedFactId: factId }] }, orderBy: { id: "asc" } });
    for (const linked of incoming) {
      if (options.batch?.deletingFactIds?.has(`${tenantId}:${linked.id}`)) continue;
      if (!prepared.candidateIds.includes(linked.id)) {
        throw new ContinuityWriteError("STALE_PREPARE", "An incoming fact link changed after preparation");
      }
      const clearSupersedes = linked.supersedesFactId !== null && deletingIds.has(linked.supersedesFactId);
      const clearLinked = linked.linkedFactId !== null && deletingIds.has(linked.linkedFactId);
      const saved = await tx.fact.update({ where: { tenantId_id: { tenantId, id: linked.id } },
        data: { supersedesFactId: clearSupersedes ? null : linked.supersedesFactId,
          linkedFactId: clearLinked ? null : linked.linkedFactId,
          linkKind: clearLinked ? null : linked.linkKind,
          revision: { increment: 1 }, updatedAt: continuityNow() } });
      await setHistoryRevision(tx, tenantId, linked.id, saved.revision);
      const linkedScope = scopeOf(linked);
      const linkedEventType = "knowledge.fact_links_cleared";
      const linkedEventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey,
        recordType: "fact", recordId: linked.id, scope: linkedScope,
        eventType: linkedEventType, actorId: actor,
        payload: { id: linked.id, key: linked.key, deletedFactId: factId,
          deletedFactIds: [linked.supersedesFactId, linked.linkedFactId]
            .filter((id): id is string => Boolean(id && deletingIds.has(id))),
          supersedesFactId: saved.supersedesFactId, linkedFactId: saved.linkedFactId } });
      audits.push({ scope: linkedScope, eventId: linkedEventId,
        eventType: linkedEventType, targeted: false });
    }
    revision = row!.revision + 1;
    await tx.vectorRecord.deleteMany({ where: { tenantId, sourceTable: "facts", sourceId: factId } });
    await tx.fact.delete({ where: { tenantId_id: { tenantId, id: factId } } });
    await closeOpenPossibleDuplicates(tx, { tenantId, factIds: [factId],
      status: "closed", actorId: actor, operationKey: auditOperationKey });
    await setHistoryRevision(tx, tenantId, factId, revision);
    const eventType = "knowledge.fact_deleted";
    const eventId = await recordAudit(tx, { tenantId, operationKey: auditOperationKey, recordType: "fact",
      recordId: factId, scope, eventType, actorId: actor,
      payload: { id: factId, key: row!.key,
        ...(fingerprint ? { sourceClaimFingerprint: fingerprint } : {}) } });
    audits.push({ scope, eventId, eventType, targeted: true });
  } else {
    throw new ContinuityWriteError("INVALID_OPERATION", "Unsupported fact operation");
  }
  await options.onStep?.("afterRow");
  await options.onStep?.("afterAudit");
  const anchors = new Map<string, Audit>();
  for (const audit of audits) {
    const key = `${audit.scope.scopeType}:${audit.scope.scopeId}`;
    if (audit.targeted || !anchors.has(key)) anchors.set(key, audit);
  }
  for (const audit of [...anchors.entries()].sort(([a], [b]) => a.localeCompare(b)).map((entry) => entry[1])) {
    await bumpOrQueue(tx, { tenantId, operationKey: auditOperationKey, scope: audit.scope,
      eventId: audit.eventId, eventType: audit.eventType, actorId: actor, recordType: "fact", recordId: factId }, options.batch);
  }
  const result: CommitResult = { id: factId, revision, changed, alreadyApplied: false };
  if (prepared.useReceipt !== false) await writeOperationReceipt(tx, { createdAt: continuityNow(),
    tenantId, operationKey, principalType: operation.principal.kind,
    principalId: actor, action: operation.kind, targetType: "fact", targetId: factId,
    payloadHash: prepared.payloadHash, resultJson: result
  });
  await options.onStep?.("afterReceipt");
  return result;
}

export async function commit(prepared: PreparedFact, options: CommitOptions = {}): Promise<CommitResult> {
  if (options.tx) return commitInTransaction(options.tx, prepared, options);
  return withRetry(async () => {
      return await prisma.$transaction((tx) => commitInTransaction(tx, prepared, options),
        { timeout: 30_000, maxWait: 10_000 });
    }, "The fact write could not commit");
}

export async function upsertFactForPrincipal(fact: FactInput, principal: Principal, tx?: Prisma.TransactionClient): Promise<CommitResult> {
  const parsed = FactWriteSchema.parse(fact);
  const operationKey = parsed.operationId
    ? hash(["fact.upsert", actorId(principal), parsed.tenantId, parsed.operationId])
    : randomUUID();
  const prepared = await prepare({ kind: "fact.upsert", operationKey, principal,
    fact: parsed as FactInput, expectedRevision: parsed.expectedRevision });
  prepared.useReceipt = Boolean(parsed.operationId);
  return commit(prepared, { tx });
}
