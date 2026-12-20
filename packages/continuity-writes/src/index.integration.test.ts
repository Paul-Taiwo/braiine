import { createHash, randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import { bootstrapConventions, commit, prepare, resolveConnectionPrincipal, recordCommand, upsertFactForPrincipal,
  writeDecisionForPrincipal, writeTaskForPrincipal, copyTaskOperationReceipts,
  prepareConventionLifecycle, commitConventionLifecycle, prepareTransfer, commitTransfer,
  prepareRecordDelete, commitRecordDelete } from "./index.js";
import { prepareRecordLifecycle, commitRecordLifecycle } from "./index.js";
import { prepareBulkDelete, commitBulkDelete, prepareExtractedClaims, commitExtractedClaims } from "./index.js";
import { prepareConventionWrite, commitConventionWrite, prepareFolderUpdate, commitFolderUpdate } from "./index.js";
import { prepareProjectedConvention, commitProjectedConvention } from "./index.js";
import { withContinuityClock } from "./index.js";
import { prepareRecord, commitRecord } from "./index.js";
import { prepareFolderDelete, commitFolderDelete } from "./index.js";
import { prepareFolderCreate, commitFolderCreate, prepareArtifactCreate, commitArtifactCreate,
  queueArtifactStorageCleanup } from "./index.js";
import { retireConnectorDocumentClaims, drainVectorOutbox } from "./index.js";
import { backfillRetiredConnectorFacts } from "./backfill-retired-connector-facts.js";
import { backfillDanglingFactLinks } from "./backfill-dangling-fact-links.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

async function fixture(run: (ids: { tenantId: string; userId: string; principal: { kind: "user"; userId: string } }) => Promise<void>) {
  const suffix = randomUUID();
  const tenantId = `continuity-${suffix}`;
  const userId = `user-${suffix}`;
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
  await prisma.user.create({ data: { id: userId, email: `${suffix}@example.test` } });
  await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
  try {
    await run({ tenantId, userId, principal: { kind: "user", userId } });
  } finally {
    await prisma.vectorRecord.deleteMany({ where: { tenantId } });
    await prisma.fact.deleteMany({ where: { tenantId } });
    await prisma.convention.deleteMany({ where: { tenantId } });
    await prisma.knowledgeFolder.deleteMany({ where: { tenantId } });
    await prisma.connection.deleteMany({ where: { tenantId } });
    await prisma.decision.deleteMany({ where: { tenantId } });
    await prisma.task.deleteMany({ where: { tenantId } });
    await prisma.commitment.deleteMany({ where: { tenantId } });
    await prisma.taskOperation.deleteMany({ where: { tenantId } });
    await prisma.factRevision.deleteMany({ where: { tenantId } });
    await prisma.eventLog.deleteMany({ where: { tenantId } });
    await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
    await prisma.workingState.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.user.delete({ where: { id: userId } });
  }
}

function fact(tenantId: string, id: string, scopeId: string, value = "first") {
  return {
    id, tenantId, key: "review.rule", valueJson: { value },
    scope: { scopeType: "org" as const, scopeId }
  };
}

describe("continuity fact write boundary", () => {
  it("upserting a new fact supersedes every current exact-key peer", async () => fixture(async ({ tenantId, principal }) => {
    const ids = [0, 1, 2].map(() => `fact-${randomUUID()}`);
    for (const [index, id] of ids.slice(0, 2).entries()) {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: fact(tenantId, id, tenantId, `old-${index}`) }));
    }
    const operationKey = randomUUID();
    const result = await commit(await prepare({ kind: "fact.upsert", operationKey, principal,
      fact: fact(tenantId, ids[2], tenantId, "new") }));
    expect(result).toMatchObject({ changed: true });
    const rows = await prisma.fact.findMany({ where: { tenantId, key: "review.rule" } });
    expect(rows.filter((row) => row.validUntil === null).map((row) => row.id)).toEqual([ids[2]]);
    expect(rows.filter((row) => row.id !== ids[2]).every((row) => row.validUntil && row.revision === 2))
      .toBe(true);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
      sourceId: { in: ids.slice(0, 2) } } })).toBe(0);
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(3);
    expect(await prisma.workingStateRevision.count({ where: { tenantId, operationKey } })).toBe(1);
  }));

  it("links an exact-key upsert to the newest created peer", async () => fixture(async ({ tenantId, principal }) => {
    const suffix = randomUUID();
    const olderId = `a-peer-${suffix}`;
    const newerId = `z-peer-${suffix}`;
    const currentId = `current-${suffix}`;
    for (const [id, value] of [[olderId, "older"], [newerId, "newer"]] as const) {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: fact(tenantId, id, tenantId, value) }));
    }
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: fact(tenantId, currentId, tenantId, "current") }));
    const current = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: currentId } } });
    expect(current.supersedesFactId).toBe(newerId);
    expect(await prisma.fact.count({ where: { tenantId, key: "review.rule", validUntil: null } })).toBe(1);
  }));

  it("updates a restated fact's supersedes link to the newest current peer", async () => fixture(async ({ tenantId, principal }) => {
    const firstId = `first-${randomUUID()}`;
    const restatedId = `restated-${randomUUID()}`;
    const returnedId = `returned-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, firstId, tenantId, "first") }));
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: fact(tenantId, restatedId, tenantId, "second") }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, returnedId, tenantId, "returned") }));
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, restatedId, tenantId, "restated") }));
    const restated = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: restatedId } } });
    expect(restated.supersedesFactId).toBe(returnedId);
    expect(restated.linkedFactId).toBe(returnedId);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: returnedId } } })).validUntil).not.toBeNull();
  }));

  it("rechecks exact-key peers before an always-insert upsert commits", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const prepared = await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId, "new"), conflictStrategy: "always_insert" } });
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, `fact-${randomUUID()}`, tenantId, "intervening") }));
    await expect(commit(prepared)).rejects.toMatchObject({ code: "STALE_PREPARE" });
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(0);
  }));
  it("supersedes every current same-key peer in one fact update", async () => fixture(async ({ tenantId, principal }) => {
    const ids = [0, 1, 2].map(() => `fact-${randomUUID()}`);
    for (const [index, id] of ids.entries()) {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: fact(tenantId, id, tenantId, `value-${index}`) }));
    }
    const operationKey = randomUUID();
    const result = await commit(await prepare({ kind: "fact.update", operationKey, principal,
      expectedRevision: 1, fact: fact(tenantId, ids[0], tenantId, "new value") }));
    expect(result).toMatchObject({ changed: true, revision: 2 });
    const rows = await prisma.fact.findMany({ where: { tenantId, key: "review.rule" } });
    expect(rows.filter((row) => row.validUntil === null).map((row) => row.id)).toEqual([ids[0]]);
    expect(rows.filter((row) => row.id !== ids[0]).every((row) => row.validUntil && row.revision === 2))
      .toBe(true);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
      sourceId: { in: ids.slice(1) } } })).toBe(0);
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(3);
    expect(await prisma.workingStateRevision.count({ where: { tenantId, operationKey } })).toBe(1);
  }));
  it("rejects a fact update when a same-key fact appears after preparation", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const edit = await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "edited") });
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, `fact-${randomUUID()}`, tenantId, "new peer") }));
    await expect(commit(edit)).rejects.toMatchObject({ code: "STALE_PREPARE" });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toEqual({ value: "first" });
  }));

  it("lets a connector update its own fact without superseding a human same-key fact", async () => fixture(async ({ tenantId, userId, principal }) => {
    const connection = await prisma.connection.create({ data: { id: `connection-${randomUUID()}`,
      tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: userId } });
    const connectionPrincipal = await resolveConnectionPrincipal(tenantId, connection.id);
    const connectorId = `fact-${randomUUID()}`;
    const humanId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: connectionPrincipal, fact: fact(tenantId, connectorId, tenantId) }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, humanId, tenantId, "human") }));
    expect(await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(),
      principal: connectionPrincipal, expectedRevision: 1,
      fact: fact(tenantId, connectorId, tenantId, "connector edit") })))
      .toMatchObject({ changed: true, revision: 2 });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: humanId } } })).validUntil)
      .toBeNull();
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: humanId } } })).valueJson)
      .toEqual({ value: "human" });
  }));
  it("backfills only retired connector facts in bounded, repeatable batches", async () => fixture(async ({ tenantId, userId }) => {
    const oldTime = new Date("2025-01-02T03:04:05.000Z");
    const newerTime = new Date("2025-01-03T03:04:05.000Z");
    const createLegacy = async (id: string, staleAt: Date | null, storedBy: string) => {
      await prisma.fact.create({ data: { id, tenantId, key: id, valueJson: { value: id },
        scopeType: "org", scopeId: tenantId, validUntil: staleAt, staleAt, storedBy } });
    };
    const first = `fact-${randomUUID()}`;
    const second = `fact-${randomUUID()}`;
    const human = `fact-${randomUUID()}`;
    const active = `fact-${randomUUID()}`;
    await createLegacy(first, oldTime, "connection:retired-1");
    await createLegacy(second, newerTime, "connection:retired-2");
    await createLegacy(human, oldTime, userId);
    await createLegacy(active, null, "connection:active");
    const batches: number[] = [];
    expect(await backfillRetiredConnectorFacts({ tenantId, batchSize: 1,
      onBatch: ({ updated }) => batches.push(updated) })).toEqual({ scanned: 2, updated: 2 });
    expect(batches).toEqual([1, 2]);
    const rows = await prisma.fact.findMany({ where: { tenantId },
      select: { id: true, archivedAt: true } });
    const markers = new Map(rows.map((row) => [row.id, row.archivedAt]));
    expect(markers.get(first)).toEqual(oldTime);
    expect(markers.get(second)).toEqual(newerTime);
    expect(markers.get(human)).toBeNull();
    expect(markers.get(active)).toBeNull();
    expect(await backfillRetiredConnectorFacts({ tenantId, batchSize: 1 }))
      .toEqual({ scanned: 0, updated: 0 });
  }));
  it("archives a retired connector fact and lets a person restore its vector", async () => fixture(async ({ tenantId, principal }) => {
    const connection = await prisma.connection.create({ data: { id: `connection-${randomUUID()}`,
      tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: principal.userId } });
    const connectionPrincipal = await resolveConnectionPrincipal(tenantId, connection.id);
    const id = `src_fact_${randomUUID()}`;
    const sourceRef = "source://fake/retired-fact";
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: connectionPrincipal, fact: { ...fact(tenantId, id, tenantId),
        sourceRef, key: "retired.connector.fact" } }));
    await prisma.$transaction((tx) => retireConnectorDocumentClaims(tx, {
      tenantId, connectionId: connection.id, sourceRef,
      keep: { facts: [], decisions: [], tasks: [], conventions: [] }, operationKey: randomUUID()
    }));
    const retired = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    expect(retired.archivedAt).toEqual(retired.staleAt);
    expect(retired.validUntil).toEqual(retired.staleAt);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
    const archive = await commit(await prepare({ kind: "fact.archive", operationKey: randomUUID(),
      principal, tenantId, factId: id, expectedRevision: retired.revision }));
    expect(archive).toMatchObject({ changed: false, revision: retired.revision });
    const restored = await commit(await prepare({ kind: "fact.restore", operationKey: randomUUID(),
      principal, tenantId, factId: id, expectedRevision: retired.revision }));
    expect(restored).toMatchObject({ changed: true, revision: retired.revision + 1 });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ archivedAt: null, validUntil: null, staleAt: null, storedBy: principal.userId });
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
  }));
  it("backfills dangling fact links in repeatable bounded batches", async () => fixture(async ({ tenantId }) => {
    const targets = [0, 1].map(() => `fact-${randomUUID()}`);
    const linked = [0, 1].map(() => `fact-${randomUUID()}`);
    for (const [index, targetId] of targets.entries()) {
      await prisma.fact.create({ data: { id: targetId, tenantId,
        key: `target.${index}`, valueJson: { value: index }, scopeType: "org", scopeId: tenantId } });
      await prisma.fact.create({ data: { id: linked[index], tenantId,
        key: `linked.${index}`, valueJson: { value: index }, scopeType: "org", scopeId: tenantId,
        supersedesFactId: targetId, linkedFactId: targetId, linkKind: "supersedes" } });
    }
    const healthyTargetId = `fact-${randomUUID()}`;
    const healthyLinkedId = `fact-${randomUUID()}`;
    await prisma.fact.create({ data: { id: healthyTargetId, tenantId,
      key: "healthy.target", valueJson: { value: "live" }, scopeType: "org", scopeId: tenantId } });
    await prisma.fact.create({ data: { id: healthyLinkedId, tenantId,
      key: "healthy.link", valueJson: { value: "live" }, scopeType: "org", scopeId: tenantId,
      linkedFactId: healthyTargetId, linkKind: "derives" } });
    await prisma.fact.deleteMany({ where: { tenantId, id: { in: targets } } });
    expect(await backfillDanglingFactLinks({ tenantId, batchSize: 1 })).toEqual({ scanned: 3, updated: 2 });
    for (const id of linked) {
      expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
        .toMatchObject({ supersedesFactId: null, linkedFactId: null, linkKind: null, revision: 2 });
      expect(await prisma.factRevision.count({ where: { tenantId, factId: id } })).toBe(2);
      expect(await prisma.eventLog.count({ where: { tenantId, resourceType: "fact",
        resourceId: id, eventType: "knowledge.fact_links_cleared" } })).toBe(1);
    }
    expect(await prisma.workingStateRevision.count({ where: { tenantId,
      scopeType: "org", scopeId: tenantId } })).toBe(2);
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: healthyLinkedId } } })).toMatchObject({ linkedFactId: healthyTargetId, revision: 1 });
    expect(await backfillDanglingFactLinks({ tenantId, batchSize: 1 })).toEqual({ scanned: 1, updated: 0 });
  }));
  it("deletes a linked fact pair in one bulk operation", async () => fixture(async ({ tenantId, principal }) => {
    const baseId = `fact-a-${randomUUID()}`;
    const linkedId = `fact-z-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, baseId, tenantId) }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, linkedId, tenantId, "linked"),
        linkedFactId: baseId, linkKind: "derives" } }));
    const prepared = await prepareBulkDelete({ operationKey: randomUUID(), principal,
      tenantIds: [tenantId], items: [
        { kind: "fact", id: baseId, expectedRevision: 1 },
        { kind: "fact", id: linkedId, expectedRevision: 1 }
      ] });
    expect(await commitBulkDelete(prepared)).toMatchObject({ deleted: 2 });
    expect(await prisma.fact.count({ where: { tenantId, id: { in: [baseId, linkedId] } } })).toBe(0);
  }));
  it("clears two bulk-deleted targets from one surviving fact with one audit", async () => fixture(async ({ tenantId, principal }) => {
    const firstId = `fact-a-${randomUUID()}`;
    const secondId = `fact-b-${randomUUID()}`;
    const linkedId = `fact-z-${randomUUID()}`;
    for (const [index, id] of [firstId, secondId].entries()) {
      await prisma.fact.create({ data: { id, tenantId, key: `bulk.target.${index}`,
        valueJson: { value: index }, scopeType: "org", scopeId: tenantId } });
    }
    await prisma.fact.create({ data: { id: linkedId, tenantId, key: "bulk.linked",
      valueJson: { value: "linked" }, scopeType: "org", scopeId: tenantId,
      supersedesFactId: firstId, linkedFactId: secondId, linkKind: "derives" } });
    const operationKey = randomUUID();
    const prepared = await prepareBulkDelete({ operationKey, principal, tenantIds: [tenantId],
      items: [
        { kind: "fact", id: firstId, expectedRevision: 1 },
        { kind: "fact", id: secondId, expectedRevision: 1 }
      ] });
    expect(await commitBulkDelete(prepared)).toMatchObject({ deleted: 2 });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: linkedId } } })).toMatchObject({ supersedesFactId: null,
      linkedFactId: null, linkKind: null, revision: 2 });
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey,
      resourceType: "fact", resourceId: linkedId } })).toBe(1);
    expect(await prisma.workingStateRevision.count({ where: { tenantId, operationKey } })).toBe(1);
  }));
  it("rejects a foreign org scope ID at the shared authorization boundary", async () => fixture(async ({ tenantId, userId, principal }) => {
    await expect(commitFolderCreate(await prepareFolderCreate({ tenantId,
      folderId: `folder-${randomUUID()}`, name: "Wrong org", folderKind: "docs",
      scope: { scopeType: "org", scopeId: "another-org" },
      operationKey: randomUUID(), principal }))).rejects.toMatchObject({ code: "INVALID_SCOPE" });
    expect(await prisma.knowledgeFolder.count({ where: { tenantId, createdBy: userId } })).toBe(0);
  }));
  it("keeps direct task writes and their commitment in one audited operation", async () => fixture(async ({ tenantId, principal }) => {
    const id = `task-${randomUUID()}`;
    await writeTaskForPrincipal({ id, tenantId, title: "Review deployment", status: "open",
      scope: { scopeType: "org", scopeId: tenantId } }, principal);
    expect(await prisma.commitment.findUnique({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ title: "Review deployment", status: "open", scopeId: tenantId });
    const audits = await prisma.eventLog.findMany({ where: { tenantId, kind: "audit", resourceType: "task", resourceId: id } });
    expect(audits).toHaveLength(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).version)
      .toBe(1n);
    await commitRecordLifecycle(await prepareRecordLifecycle({ kind: "task.archive", tenantId,
      recordId: id, expectedRevision: 1, operationKey: randomUUID(), principal }));
    expect((await prisma.commitment.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).status)
      .toBe("archived");
    await commitRecordDelete(await prepareRecordDelete({ kind: "task", tenantId,
      recordId: id, expectedRevision: 2, operationKey: randomUUID(), principal }));
    expect(await prisma.commitment.findUnique({ where: { tenantId_id: { tenantId, id } } })).toBeNull();
  }));
  it("anchors a folder subtree deletion on the selected root", async () => fixture(async ({ tenantId, userId, principal }) => {
    const rootId = `folder-${randomUUID()}`;
    const childId = `folder-${randomUUID()}`;
    await prisma.knowledgeFolder.create({ data: { id: rootId, tenantId,
      name: "Root", folderKind: "docs", createdBy: userId,
      scopeType: "org", scopeId: tenantId } });
    await prisma.knowledgeFolder.create({ data: { id: childId, tenantId,
      name: "Child", folderKind: "docs", createdBy: userId, parentId: rootId,
      scopeType: "org", scopeId: tenantId } });
    const operationKey = randomUUID();
    await commitFolderDelete(await prepareFolderDelete({ tenantId, folderId: rootId,
      operationKey, principal }));
    const state = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
    const anchor = await prisma.eventLog.findUniqueOrThrow({ where: { id: state.sourceEventId! } });
    expect(anchor.resourceId).toBe(rootId);
  }));
  it("accepts reordered object keys in an explicit operation retry", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const first = await commit(await prepare({ kind: "fact.create", operationKey, principal,
      fact: { ...fact(tenantId, id, tenantId), valueJson: { alpha: 1, beta: 2 } } }));
    const retry = await commit(await prepare({ kind: "fact.create", operationKey, principal,
      fact: { ...fact(tenantId, id, tenantId), valueJson: { beta: 2, alpha: 1 } } }));
    expect(retry).toEqual({ ...first, alreadyApplied: true });
  }));
  it("maps a concurrent cross-kind operation-key conflict to IDEMPOTENCY_CONFLICT", async () => fixture(async ({ tenantId, principal }) => {
    const decision = await prepareRecord("decision", { id: `decision-${randomUUID()}`, tenantId,
      title: "Cross-kind receipt", status: "accepted", operationId: randomUUID(),
      scope: { scopeType: "org", scopeId: tenantId } }, principal);
    const factWrite = await prepare({ kind: "fact.create", operationKey: decision.operationKey,
      principal, fact: fact(tenantId, `fact-${randomUUID()}`, tenantId) });
    let seen = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(release, 300);
    const run = (write: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      prisma.$transaction((tx) => {
        const wrapped = new Proxy(tx, { get(target, property, receiver) {
          if (property !== "continuityOperation") return Reflect.get(target, property, receiver);
          return new Proxy(target.continuityOperation, { get(delegate, method, delegateReceiver) {
            if (method !== "findUnique") return Reflect.get(delegate, method, delegateReceiver);
            return async (args: Prisma.ContinuityOperationFindUniqueArgs) => {
              const result = await delegate.findUnique(args);
              if (!result) {
                seen += 1;
                if (seen === 2) release();
                await gate;
              }
              return result;
            };
          } });
        } }) as Prisma.TransactionClient;
        return write(wrapped);
      }, { timeout: 10_000, maxWait: 10_000 });
    try {
      const outcomes = await Promise.allSettled([
        run((tx) => commit(factWrite, { tx })), run((tx) => commitRecord(decision, tx))
      ]);
      expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((item) => item.status === "rejected")
        .map((item) => (item as PromiseRejectedResult).reason.code))
        .toEqual(["IDEMPOTENCY_CONFLICT"]);
    } finally {
      clearTimeout(timer);
      release();
    }
  }));
  it("timestamps delete tombstones with the continuity clock", async () => fixture(async ({ tenantId, principal }) => {
    const fixed = new Date("2024-04-05T06:07:08.000Z");
    const id = `decision-${randomUUID()}`;
    await writeDecisionForPrincipal({ id, tenantId, title: "Time-bound decision", status: "accepted",
      operationId: randomUUID(), scope: { scopeType: "org", scopeId: tenantId } }, principal);
    await withContinuityClock(() => fixed, async () => {
      await commitRecordDelete(await prepareRecordDelete({ kind: "decision", tenantId,
        recordId: id, expectedRevision: 1, operationKey: randomUUID(), principal }));
    });
    const tombstone = await prisma.decisionRevision.findFirstOrThrow({ where: { tenantId,
      decisionId: id, captureKind: "delete" } });
    expect(tombstone.capturedAt).toEqual(fixed);
  }));
  it("timestamps operation receipts with the continuity clock", async () => fixture(async ({ tenantId, principal }) => {
    const fixed = new Date("2024-04-05T06:07:08.000Z");
    const operationKey = randomUUID();
    await withContinuityClock(() => fixed, async () => {
      await commit(await prepare({ kind: "fact.create", operationKey, principal,
        fact: fact(tenantId, `fact-${randomUUID()}`, tenantId) }));
    });
    expect((await prisma.continuityOperation.findUniqueOrThrow({ where: {
      tenantId_operationKey: { tenantId, operationKey } } })).createdAt).toEqual(fixed);
  }));
  it("does not let a connection mutate human conventions or rename human folders", async () => fixture(async ({ tenantId, userId }) => {
    const conventionId = `conv-${randomUUID()}`;
    const folderId = `folder-${randomUUID()}`;
    const connectionId = `connection-${randomUUID()}`;
    await prisma.convention.create({ data: { id: conventionId, tenantId,
      key: "deploy.window", value: "Friday", source: "web-ui",
      scopeType: "org", scopeId: tenantId } });
    await prisma.knowledgeFolder.create({ data: { id: folderId, tenantId,
      name: "Human folder", folderKind: "docs", createdBy: userId,
      scopeType: "org", scopeId: tenantId } });
    await prisma.connection.create({ data: { id: connectionId, tenantId,
      kind: "notion", credentialsEncrypted: "test", createdBy: userId } });
    const principal = await resolveConnectionPrincipal(tenantId, connectionId);
    await expect(async () => commitConventionWrite(await prepareConventionWrite({
      kind: "convention.update", tenantId, conventionId, value: "Saturday",
      operationKey: randomUUID(), principal })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await expect(async () => commitConventionLifecycle(await prepareConventionLifecycle({
      kind: "convention.archive", tenantId, conventionId,
      operationKey: randomUUID(), principal })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await expect(async () => commitRecordDelete(await prepareRecordDelete({
      kind: "convention", tenantId, recordId: conventionId,
      operationKey: randomUUID(), principal })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await expect(async () => commitFolderUpdate(await prepareFolderUpdate({
      tenantId, folderId, name: "Hijacked folder", operationKey: randomUUID(), principal })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
  }));
  it("rejects transferring a fact with links across scopes", async () => fixture(async ({ tenantId, userId, principal }) => {
    const baseId = `fact-${randomUUID()}`;
    const linkedId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, baseId, tenantId) }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, linkedId, tenantId), key: "linked.rule",
        linkedFactId: baseId, linkKind: "derives" } }));
    const move = (recordId: string) => prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId, expectedRevision: 1, operationKey: randomUUID(),
      toScope: { scopeType: "individual", scopeId: userId }, principal });
    await expect(commitTransfer(await move(linkedId))).rejects.toMatchObject({ code: "FACT_LINK_SCOPE_CONFLICT" });
    await expect(commitTransfer(await move(baseId))).rejects.toMatchObject({ code: "FACT_LINK_SCOPE_CONFLICT" });
  }));
  it("rejects restoring a fact that merely expired", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), validUntil: new Date(Date.now() - 60_000).toISOString() } }));
    await expect(commit(await prepare({ kind: "fact.restore", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 1 }))).rejects.toMatchObject({ code: "INVALID_OPERATION" });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).validUntil)
      .not.toBeNull();
  }));
  it("treats restoring a live fact as a no-op", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    expect(await commit(await prepare({ kind: "fact.restore", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 1 }))).toMatchObject({ id, revision: 1, changed: false });
  }));
  it("rejects restoring a superseded fact", async () => fixture(async ({ tenantId, principal }) => {
    const oldId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, oldId, tenantId) }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, `fact-${randomUUID()}`, tenantId, "new"), supersedesFactId: oldId } }));
    const old = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } });
    await expect(commit(await prepare({ kind: "fact.restore", operationKey: randomUUID(), principal,
      tenantId, factId: oldId, expectedRevision: old.revision })))
      .rejects.toMatchObject({ code: "INVALID_OPERATION" });
  }));
  it("does not deadlock extracted claims presented in opposite orders", async () => fixture(async ({ tenantId, principal }) => {
    const ids = [`fact-${randomUUID()}`, `fact-${randomUUID()}`];
    const claims = ids.map((id, index) => ({ kind: "fact" as const,
      value: { ...fact(tenantId, id, tenantId), key: `extracted.rule.${index}` } }));
    const first = await prepareExtractedClaims(claims, principal,
      { tenantId, scope: { scopeType: "org", scopeId: tenantId } }, "source-a");
    const second = await prepareExtractedClaims([...claims].reverse(), principal,
      { tenantId, scope: { scopeType: "org", scopeId: tenantId } }, "source-b");
    let count = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(release, 300);
    const run = (batch: typeof first) => prisma.$transaction((tx) => {
      let locks = 0;
      const wrapped = new Proxy(tx, { get(target, property, receiver) {
        if (property !== "factWriteLock") return Reflect.get(target, property, receiver);
        return new Proxy(target.factWriteLock, { get(delegate, method, delegateReceiver) {
          if (method !== "upsert") return Reflect.get(delegate, method, delegateReceiver);
          return async (args: Prisma.FactWriteLockUpsertArgs) => {
            const result = await delegate.upsert(args);
            locks += 1;
            if (locks === 3) {
              count += 1;
              if (count === 2) release();
              await gate;
            }
            return result;
          };
        } });
      } }) as Prisma.TransactionClient;
      return commitExtractedClaims(batch, wrapped);
    }, { timeout: 10_000, maxWait: 10_000 });
    try {
      const results = await Promise.allSettled([run(first), run(second)]);
      expect(results.some((result) => result.status === "rejected"
        && /deadlock detected|40P01|P2034/.test(String(result.reason)))).toBe(false);
    } finally {
      clearTimeout(timer);
      release();
    }
  }));
  it("rejects a decision extraction prepared before a similar decision appeared", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const title = "Single Write Path Decision";
    const rationale = "All continuity writes go through packages/continuity-writes";
    const input = { id: `ing_dec_${randomUUID()}`, tenantId, title, rationale,
      status: "open" as const, sourceRef: "ingest://decision", scope };
    const prepared = await prepareExtractedClaims([{ kind: "decision", value: input }], principal,
      { tenantId, scope });
    const acceptedId = `accepted-${randomUUID()}`;
    await writeDecisionForPrincipal({ ...input, id: acceptedId, status: "accepted" }, principal);
    await expect(commitExtractedClaims(prepared)).rejects.toMatchObject({ code: "STALE_PREPARE" });
    expect(await prisma.decision.count({ where: { tenantId } })).toBe(1);
  }));
  it("deduplicates a near-identical decision before its original vector job runs", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const rationale = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu";
    const id = `accepted-${randomUUID()}`;
    await writeDecisionForPrincipal({ id, tenantId, title: "Choose durable queue alpha",
      rationale, status: "accepted", scope }, principal);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "decisions" } })).toBe(0);
    const prepared = await prepareExtractedClaims([{ kind: "decision", value: {
      id: `ing_dec_${randomUUID()}`, tenantId, title: "Choose durable queue beta",
      rationale, status: "open", sourceRef: "ingest://near-duplicate", scope } }], principal,
    { tenantId, scope });
    const result = await commitExtractedClaims(prepared);
    expect(result[0]?.id).toBe(id);
    expect(await prisma.decision.count({ where: { tenantId } })).toBe(1);
    expect((await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).status)
      .toBe("accepted");
  }));
  it("deduplicates near-identical decisions within one extracted batch", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const rationale = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu";
    const prepared = await prepareExtractedClaims([
      { kind: "decision", value: { id: `ing_dec_${randomUUID()}`, tenantId,
        title: "Choose durable queue alpha", rationale, status: "open", scope } },
      { kind: "decision", value: { id: `ing_dec_${randomUUID()}`, tenantId,
        title: "Choose durable queue beta", rationale, status: "open", scope } }
    ], principal, { tenantId, scope });
    const results = await commitExtractedClaims(prepared);
    expect(results.map((result) => result.id)).toEqual([results[0]?.id, results[0]?.id]);
    expect(await prisma.decision.count({ where: { tenantId } })).toBe(1);
  }));
  it("keeps a different-content extracted decision beside an existing one", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const title = "Queue choice";
    await writeDecisionForPrincipal({ id: `accepted-${randomUUID()}`, tenantId, title,
      rationale: "Use Postgres for durable task queues", status: "accepted", scope }, principal);
    const prepared = await prepareExtractedClaims([{ kind: "decision", value: {
      id: `ing_dec_${randomUUID()}`, tenantId, title,
      rationale: "Use Kafka streams for high volume telemetry", status: "open",
      sourceRef: "ingest://another-choice", scope } }], principal, { tenantId, scope });
    const result = await commitExtractedClaims(prepared);
    expect(result).toHaveLength(1);
    expect(result[0]?.changed).toBe(true);
    expect(await prisma.decision.count({ where: { tenantId } })).toBe(2);
  }));
  it("keeps a stored decision reason when the same decision is extracted again without one", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const decision = { id: `ing_dec_${randomUUID()}`, tenantId, title: "Use Postgres for the queue",
      status: "open" as const, sourceRef: "ingest://text", scope };
    await commitExtractedClaims(await prepareExtractedClaims([{ kind: "decision",
      value: { ...decision, rationale: "It is already in the stack" } }], principal, { tenantId, scope }));
    await commitExtractedClaims(await prepareExtractedClaims([{ kind: "decision", value: decision }],
      principal, { tenantId, scope }));
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decision.id } } }))
      .toMatchObject({ rationale: "It is already in the stack", revision: 1 });
  }));
  it("replaces a stored decision reason when the same decision is extracted with a new one", async () => fixture(async ({ tenantId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const decision = { id: `ing_dec_${randomUUID()}`, tenantId, title: "Use Postgres for the queue",
      status: "open" as const, sourceRef: "ingest://text", scope };
    await commitExtractedClaims(await prepareExtractedClaims([{ kind: "decision",
      value: { ...decision, rationale: "It is already in the stack" } }], principal, { tenantId, scope }));
    await commitExtractedClaims(await prepareExtractedClaims([{ kind: "decision",
      value: { ...decision, rationale: "It survives restarts" } }], principal, { tenantId, scope }));
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decision.id } } }))
      .toMatchObject({ rationale: "It survives restarts", revision: 2 });
  }));
  it("keeps identical extracted decisions separate across scopes", async () => fixture(async ({ tenantId, userId, principal }) => {
    const title = "Single Write Path Decision";
    const rationale = "All continuity writes go through packages/continuity-writes";
    await writeDecisionForPrincipal({ id: `private-${randomUUID()}`, tenantId, title, rationale,
      status: "accepted", scope: { scopeType: "individual", scopeId: userId } }, principal);
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const prepared = await prepareExtractedClaims([{ kind: "decision", value: {
      id: `org-${randomUUID()}`, tenantId, title, rationale,
      status: "open", sourceRef: "ingest://org-review", scope } }], principal,
    { tenantId, scope });
    const result = await commitExtractedClaims(prepared);
    expect(result[0]?.changed).toBe(true);
    expect(await prisma.decision.count({ where: { tenantId } })).toBe(2);
  }));
  it("commits remaining extracted claims when a convention moves after preparation", async () => fixture(async ({ tenantId, userId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const factId = `ing_fact_${randomUUID()}`;
    const conventionId = `conv_${randomUUID()}`;
    const claims = (value: string) => [
      { kind: "fact" as const, value: { ...fact(tenantId, factId, tenantId, value),
        key: "release.owner", sourceRef: "ingest://text", storedBy: userId } },
      { kind: "convention" as const, value: { id: conventionId, tenantId, scope,
        key: "review.required", value, source: "ingest://text" } }
    ];
    await commitExtractedClaims(await prepareExtractedClaims(claims("First"), principal,
      { tenantId, scope }));
    const prepared = await prepareExtractedClaims(claims("Second"), principal,
      { tenantId, scope });
    await commitTransfer(await prepareTransfer({ kind: "convention", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: conventionId,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:convention:transfer:${randomUUID()}`, principal }));
    const moved = await prisma.convention.findUniqueOrThrow({ where: { id: conventionId } });
    await commitExtractedClaims(prepared);
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: conventionId } }))
      .toMatchObject({ scopeType: "individual", scopeId: userId,
        value: moved.value, updatedAt: moved.updatedAt });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: factId } } })).toMatchObject({ valueJson: { value: "Second" } });
  }));
  it("recreates extracted claims a person moved out and then deleted", async () => fixture(async ({ tenantId, userId, principal }) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const factId = `ing_fact_${randomUUID()}`;
    const conventionId = `conv_${randomUUID()}`;
    const claims = (value: string) => [
      { kind: "fact" as const, value: { ...fact(tenantId, factId, tenantId, value),
        key: "release.owner", sourceRef: "ingest://text", storedBy: userId } },
      { kind: "convention" as const, value: { id: conventionId, tenantId, scope,
        key: "review.required", value, source: "ingest://text" } }
    ];
    await commitExtractedClaims(await prepareExtractedClaims(claims("First"), principal,
      { tenantId, scope }));
    const toScope = { scopeType: "individual" as const, scopeId: userId };
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: factId, toScope, expectedRevision: 1,
      operationKey: randomUUID(), principal }));
    await commitTransfer(await prepareTransfer({ kind: "convention", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: conventionId, toScope, operationKey: randomUUID(), principal }));
    const movedFact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: factId } } });
    await commit(await prepare({ kind: "fact.delete", operationKey: randomUUID(), principal,
      tenantId, factId, expectedRevision: movedFact.revision }));
    const movedConvention = await prisma.conventionRevision.findFirstOrThrow({ where: { tenantId,
      conventionId }, orderBy: { captureSeq: "desc" } });
    await commitRecordDelete(await prepareRecordDelete({ kind: "convention", tenantId,
      recordId: conventionId, expectedRevision: movedConvention.captureSeq,
      operationKey: randomUUID(), principal }));
    await commitExtractedClaims(await prepareExtractedClaims(claims("Second"), principal,
      { tenantId, scope }));
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: factId } } }))
      .toMatchObject({ scopeType: "org", scopeId: tenantId, valueJson: { value: "Second" } });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: conventionId } }))
      .toMatchObject({ scopeType: "org", scopeId: tenantId, value: "Second" });
  }));
  it("finishes opposing bulk deletes without a database deadlock", async () => fixture(async ({ tenantId, principal }) => {
    const ids = [`fact-${randomUUID()}`, `fact-${randomUUID()}`];
    for (const [index, id] of ids.entries()) {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: { ...fact(tenantId, id, tenantId), key: `bulk.rule.${index}` } }));
    }
    const items = ids.map((id) => ({ kind: "fact" as const, id, expectedRevision: 1 }));
    const left = await prepareBulkDelete({ operationKey: randomUUID(), principal,
      tenantIds: [tenantId], items });
    const right = await prepareBulkDelete({ operationKey: randomUUID(), principal,
      tenantIds: [tenantId], items: [...items].reverse() });
    const results = await Promise.allSettled([commitBulkDelete(left), commitBulkDelete(right)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")
      .map((result) => (result as PromiseRejectedResult).reason.code))
      .toEqual(["STALE_PREPARE"]);
  }));
  it("keeps the source of a fact restated without one", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const input = fact(tenantId, id, tenantId);
    await upsertFactForPrincipal({ ...input, sourceRef: "source://doc-1" }, principal);
    expect(await upsertFactForPrincipal(input, principal)).toMatchObject({ revision: 1, changed: false });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).sourceRef)
      .toBe("source://doc-1");
  }));
  it.each(["decision", "task"] as const)("keeps the source of a %s restated without one", async (kind) => fixture(async ({ tenantId, principal }) => {
    const id = `${kind}-${randomUUID()}`;
    const input = { id, tenantId, title: "Restated record", status: "open" as const,
      scope: { scopeType: "org" as const, scopeId: tenantId } };
    const write = kind === "decision" ? writeDecisionForPrincipal : writeTaskForPrincipal;
    await write({ ...input, sourceRef: "source://doc-1" }, principal);
    expect(await write({ ...input, expectedRevision: 1 }, principal)).toMatchObject({ revision: 1, changed: false });
    const row = kind === "decision"
      ? await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })
      : await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    expect(row.sourceRef).toBe("source://doc-1");
  }));
  it("recreates an identical fact after deletion when no operationId was supplied", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const input = fact(tenantId, id, tenantId);
    expect((await upsertFactForPrincipal(input, principal)).changed).toBe(true);
    expect((await upsertFactForPrincipal(input, principal)).changed).toBe(false);
    const current = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    await commit(await prepare({ kind: "fact.delete", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: current.revision }));
    const recreated = await upsertFactForPrincipal(input, principal);
    expect(recreated).toMatchObject({ changed: true, alreadyApplied: false });
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(1);
  }));
  it.each(["decision", "task"] as const)("recreates an identical %s after deletion without operationId", async (kind) => fixture(async ({ tenantId, principal }) => {
    const id = `${kind}-${randomUUID()}`;
    const input = { id, tenantId, title: "Identical record", status: "open" as const,
      scope: { scopeType: "org" as const, scopeId: tenantId } };
    const write = kind === "decision" ? writeDecisionForPrincipal : writeTaskForPrincipal;
    const first = await write(input, principal);
    expect(first.changed).toBe(true);
    const deleteOperation = await prepareRecordDelete({ kind, tenantId, recordId: id,
      expectedRevision: first.revision, operationKey: randomUUID(), principal });
    await commitRecordDelete(deleteOperation);
    const recreated = await write(input, principal);
    expect(recreated).toMatchObject({ changed: true, alreadyApplied: false });
    expect(kind === "decision" ? await prisma.decision.count({ where: { tenantId, id } })
      : await prisma.task.count({ where: { tenantId, id } })).toBe(1);
  }));
  it("rejects a duplicate prepared from a source that changed before commit", async () => fixture(async ({ tenantId, principal }) => {
    const sourceId = `fact-${randomUUID()}`;
    const copyId = `fact-${randomUUID()}`;
    const source = fact(tenantId, sourceId, tenantId);
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal, fact: source }));
    const duplicate = await prepare({ kind: "fact.duplicate", operationKey: randomUUID(), principal,
      sourceFactId: sourceId, sourceExpectedRevision: 1,
      fact: { ...source, id: copyId, key: `${source.key} (copy)` } });
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { ...source, valueJson: { value: "new source value" } } }));
    await expect(commit(duplicate)).rejects.toMatchObject({ code: "STALE_PREPARE" });
    expect(await prisma.fact.count({ where: { tenantId, id: copyId } })).toBe(0);
    expect(await prisma.continuityOperation.count({ where: { tenantId,
      operationKey: duplicate.operation.operationKey } })).toBe(0);
  }));
  it("replays a committed duplicate after its source changes", async () => fixture(async ({ tenantId, principal }) => {
    const sourceId = `fact-${randomUUID()}`;
    const copyId = `fact-${randomUUID()}`;
    const source = fact(tenantId, sourceId, tenantId);
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal, fact: source }));
    const operation = { kind: "fact.duplicate" as const, operationKey: randomUUID(), principal,
      sourceFactId: sourceId, sourceExpectedRevision: 1,
      fact: { ...source, id: copyId, key: `${source.key} (copy)` } };
    const first = await commit(await prepare(operation));
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { ...source, valueJson: { value: "later" } } }));
    expect(await commit(await prepare(operation))).toEqual({ ...first, alreadyApplied: true });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: copyId } } })).valueJson)
      .toEqual({ value: "first" });
  }));
  it("archives and restores a fact with one version and the matching vector state", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const archive = { kind: "fact.archive" as const, operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 1 };
    expect(await commit(await prepare(archive))).toMatchObject({ id, revision: 2, changed: true });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).validUntil)
      .toBeInstanceOf(Date);
    expect(await commit(await prepare(archive))).toMatchObject({ revision: 2, alreadyApplied: true });
    await expect(prepare({ ...archive, operationKey: randomUUID() }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const restore = { kind: "fact.restore" as const, operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 2 };
    expect(await commit(await prepare(restore))).toMatchObject({ id, revision: 3, changed: true });
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).validUntil)
      .toBeNull();
    expect(await prisma.eventLog.count({ where: { tenantId,
      operationKey: { in: [archive.operationKey, restore.operationKey] } } })).toBe(2);
    expect(await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org",
      scopeId: tenantId, stateKey: "last_event" } })).toMatchObject({ version: 3n });
  }));
  it("restores the original memory tier in a fact vector", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), memoryTier: "org", category: "policy" } }));
    await commit(await prepare({ kind: "fact.archive", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 1 }));
    await commit(await prepare({ kind: "fact.restore", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 2 }));
    await drainVectorOutbox({ tenantId });
    const vector = await prisma.vectorRecord.findFirstOrThrow({ where: {
      tenantId, sourceTable: "facts", sourceId: id } });
    expect(vector.metadataJson).toMatchObject({ memoryTier: "org", category: "policy" });
  }));
  it("limits system writes to atomic tenant bootstrap", async () => {
    const tenantId = `bootstrap-${randomUUID()}`;
    await bootstrapConventions(tenantId);
    await bootstrapConventions(tenantId);
    expect(await prisma.convention.count({ where: { tenantId, source: "system" } })).toBe(3);
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: { kind: "system" } as never,
      fact: fact(tenantId, `fact-${randomUUID()}`, tenantId) })))
      .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
    await prisma.convention.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  });
  it("commits one fact, vector, audit, receipt and scope revision atomically", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const prepared = await prepare({ kind: "fact.create", operationKey, principal, fact: fact(tenantId, id, tenantId) });
    const result = await commit(prepared);
    expect(result).toMatchObject({ id, revision: 1, changed: true, alreadyApplied: false });
    expect(await prisma.factRevision.count({ where: { tenantId, factId: id } })).toBe(1);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
    const events = await prisma.eventLog.findMany({ where: { tenantId, operationKey } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "audit", sourceRef: `fact://${id}` });
    expect(events[0]?.idempotencyKey).toBe(`audit:${createHash("sha256")
      .update(JSON.stringify([operationKey, "fact", id, "org", tenantId])).digest("hex")}`);
    const state = await prisma.workingState.findUniqueOrThrow({
      where: { tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event" } }
    });
    expect(state.version).toBe(1n);
    expect(state.sourceEventId).toBe(events[0]?.id);
    expect((state.stateValue as { sourceRef?: string }).sourceRef).toBe(`fact://${id}`);
    expect(await prisma.workingStateRevision.findFirst({ where: { tenantId, operationKey } }))
      .toMatchObject({ sourceEventId: events[0]?.id });
    expect(await prisma.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(1);
  }));

  it("requires a revision, rejects stale writers and keeps a no-op at the same scope version", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const base = fact(tenantId, id, tenantId);
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal, fact: base }));
    const missing = { kind: "fact.update" as const, operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId, "second") };
    await expect(prepare(missing)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const noop = await commit(await prepare({ ...missing, operationKey: randomUUID(), expectedRevision: 1, fact: base }));
    expect(noop).toMatchObject({ changed: false, revision: 1 });
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, stateKey: "last_event" } })).version).toBe(1n);
    const changed = await commit(await prepare({ ...missing, operationKey: randomUUID(), expectedRevision: 1 }));
    expect(changed).toMatchObject({ changed: true, revision: 2 });
    await expect(prepare({ ...missing, expectedRevision: 1 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  }));

  it("rejects a new fact that claims an existing revision", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await expect(upsertFactForPrincipal({ ...fact(tenantId, id, tenantId), expectedRevision: 1 }, principal))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(0);
  }));

  it("detects a stale prepare after a concurrent update", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const first = await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "first writer") });
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "second writer") }));
    await expect(commit(first)).rejects.toMatchObject({ code: "STALE_PREPARE" });
  }));

  it("does not supersede a fact archived by a concurrent transaction", async () => fixture(async ({ tenantId, principal }) => {
    const oldId = `fact-${randomUUID()}`;
    const newId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, oldId, tenantId) }));
    const archive = await prepare({ kind: "fact.archive", operationKey: randomUUID(), principal,
      tenantId, factId: oldId, expectedRevision: 1 });
    const upsert = await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: fact(tenantId, newId, tenantId, "replacement") });
    let release: () => void = () => {};
    let signal: () => void = () => {};
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const archiving = prisma.$transaction((tx) => commit(archive, { tx,
      onStep: async (step) => { if (step === "afterRow") { signal(); await gate; } } }),
    { timeout: 30_000, maxWait: 10_000 });
    await entered;
    const writing = commit(upsert).then((value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }));
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 200 && !blocked; attempt += 1) {
        const rows = await prisma.$queryRaw<Array<{ count: number }>>`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `;
        blocked = (rows[0]?.count ?? 0) > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
    }
    await archiving;
    const outcome = await writing;
    expect(blocked).toBe(true);
    if (outcome.status === "rejected") {
      expect(outcome.reason).toMatchObject({ code: "STALE_FACT_WRITE" });
    } else {
      expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: newId } } })).toMatchObject({ supersedesFactId: null });
    }
    const archived = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: oldId } } });
    expect(archived.revision).toBe(2);
    expect(archived.validUntil).not.toBeNull();
    expect((await prisma.factRevision.findMany({ where: { tenantId, factId: oldId },
      orderBy: { captureSeq: "asc" } })).map((row) => row.factRevision)).toEqual([1, 2]);
  }));

  it("replays the same operation and rejects a changed payload under its key", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const input = { kind: "fact.create" as const, operationKey, principal, fact: fact(tenantId, id, tenantId) };
    const first = await commit(await prepare(input));
    expect(await commit(await prepare(input))).toEqual({ ...first, alreadyApplied: true });
    await expect(commit(await prepare({ ...input, fact: fact(tenantId, id, tenantId, "different") })))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(1);
  }));

  it("converges concurrent retries of one operation key on one receipt", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const input = { kind: "fact.create" as const, operationKey, principal, fact: fact(tenantId, id, tenantId) };
    const first = await prepare(input);
    const second = await prepare(input);
    const results = await Promise.all([commit(first), commit(second)]);
    expect(results.map((result) => result.alreadyApplied).sort()).toEqual([false, true]);
    expect(await prisma.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(1);
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(1);
  }));

  it("rejects concurrent different payloads using the same operation key", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const first = await prepare({ kind: "fact.create", operationKey, principal,
      fact: fact(tenantId, id, tenantId) });
    const second = await prepare({ kind: "fact.create", operationKey, principal,
      fact: fact(tenantId, id, tenantId, "different") });
    const outcomes = await Promise.allSettled([commit(first), commit(second)]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")
      .map((item) => (item as PromiseRejectedResult).reason.code)).toEqual(["IDEMPOTENCY_CONFLICT"]);
  }));

  it("rolls back each interrupted commit step", async () => fixture(async ({ tenantId, principal }) => {
    for (const step of ["afterPrincipalLock", "beforeRow", "afterRow", "afterAudit", "afterReceipt"] as const) {
      const id = `fact-${randomUUID()}`;
      const operationKey = randomUUID();
      const prepared = await prepare({ kind: "fact.create", operationKey, principal,
        fact: fact(tenantId, id, tenantId) });
      await expect(commit(prepared, { onStep: (observed: string) => {
        if (observed === step) throw new Error(`CRASH_${step}`);
      } })).rejects.toThrow(`CRASH_${step}`);
      expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(0);
      expect(await prisma.factRevision.count({ where: { tenantId, factId: id } })).toBe(0);
      expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
      expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(0);
      expect(await prisma.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(0);
    }
  }));

  it("serializes membership removal with a write and denies a removed user", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const prepared = await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) });
    let release: () => void = () => {};
    let signal: () => void = () => {};
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = commit(prepared, { onStep: async (step: string) => {
      if (step === "afterPrincipalLock") { signal(); await gate; }
    } });
    await entered;
    let removed = false;
    const removing = prisma.userTenantMembership.delete({
      where: { userId_tenantId: { userId, tenantId } }
    }).then(() => { removed = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(removed).toBe(false);
    release();
    await writing;
    await removing;
    await expect(commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "denied") })))
      .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
  }));

  it("rejects a prepared write when membership removal commits first", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const prepared = await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) });
    await prisma.userTenantMembership.delete({ where: { userId_tenantId: { userId, tenantId } } });
    await expect(commit(prepared)).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(0);
  }));

  it("rejects an org scope id that is not the tenant", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), scope: { scopeType: "org", scopeId: "team-alpha" } } })))
      .rejects.toMatchObject({ code: "INVALID_SCOPE" });
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(0);
  }));

  it("verifies connector identity and never lets a connector replace a human edit", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const connectionId = `connection-${randomUUID()}`;
    await prisma.connection.create({ data: {
      id: connectionId, tenantId, kind: "notion", credentialsEncrypted: "test", createdBy: userId
    } });
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: { kind: "connection", connectionId } as never,
      fact: fact(tenantId, `forged-${randomUUID()}`, tenantId) })))
      .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
    const connection = await resolveConnectionPrincipal(tenantId, connectionId);
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal: connection,
      fact: { ...fact(tenantId, id, tenantId), sourceRef: "source://page#connection=x" } }));
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "human edit") }));
    await expect(commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal: connection,
      expectedRevision: 2, fact: fact(tenantId, id, tenantId, "connector edit") })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: { kind: "connection", connectionId: "forged" } as never, fact: fact(tenantId, randomUUID(), tenantId) })))
      .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
  }));

  it("keeps a connector folder to the connection that owns it", async () => fixture(async ({ tenantId, userId }) => {
    const [ownerId, otherId] = [`connection-${randomUUID()}`, `connection-${randomUUID()}`];
    await prisma.connection.createMany({ data: [ownerId, otherId].map((id) => ({
      id, tenantId, kind: "notion", credentialsEncrypted: "test", createdBy: userId })) });
    const owner = await resolveConnectionPrincipal(tenantId, ownerId);
    const other = await resolveConnectionPrincipal(tenantId, otherId);
    const folderId = `folder-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await commitFolderCreate(await prepareFolderCreate({ tenantId, folderId, name: "Owner pages",
      folderKind: "connector", scope, operationKey: randomUUID(), principal: owner }));
    const artifactFor = async (principal: typeof owner, storedBy: string) => {
      const storageKey = `test/${randomUUID()}`;
      await queueArtifactStorageCleanup(tenantId, storageKey);
      return { tenantId, artifactId: `art-${randomUUID()}`, name: "Synced page", artifactType: "doc" as const,
        mimeType: "text/markdown", storageKey, contentHash: "a".repeat(64), sizeBytes: 1,
        visibility: "org" as const, scope, parsedMeta: {}, storedBy, folderId, shouldIndex: false,
        operationKey: randomUUID(), principal };
    };
    await expect(commitArtifactCreate(await prepareArtifactCreate(await artifactFor(other, `connection:${otherId}`))))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await commitArtifactCreate(await prepareArtifactCreate(await artifactFor(owner, `connection:${ownerId}`)));
    expect(await prisma.artifact.count({ where: { tenantId, folderId } })).toBe(1);
    await prisma.artifact.deleteMany({ where: { tenantId } });
    await prisma.continuityOutbox.deleteMany({ where: { tenantId } });
  }));

  it("stores command inputs separately from fact audit outputs", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const commandId = randomUUID();
    await prisma.$transaction((tx) => recordCommand(tx, {
      id: commandId, tenantId, scope: { scopeType: "org", scopeId: tenantId },
      eventType: "fact", actorId: userId, sourceRef: "tool://capture",
      payload: { id, key: "review.rule" }, idempotencyKey: `command:${commandId}`
    }));
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    expect((await prisma.eventLog.findUniqueOrThrow({ where: { id: commandId } })).kind).toBe("command");
    expect(await prisma.eventLog.count({ where: { tenantId, kind: "audit" } })).toBe(1);
    expect(await prisma.eventLog.count({ where: { tenantId, kind: "command" } })).toBe(1);
  }));

  it("continues a reused fact id above its delete tombstone", async () => fixture(async ({ tenantId, principal }) => {
    const id = `src_fact_${randomUUID()}`;
    const base = fact(tenantId, id, tenantId);
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal, fact: base }));
    await commit(await prepare({ kind: "fact.delete", operationKey: randomUUID(), principal,
      tenantId, factId: id, expectedRevision: 1 }));
    const replacement = await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId, "replacement") }));
    expect(replacement.revision).toBeGreaterThan(1);
    await expect(prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: fact(tenantId, id, tenantId, "stale") }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  }));

  it("supersedes a fact with two audits, one scope bump and no stale vector", async () => fixture(async ({ tenantId, principal }) => {
    const oldId = `fact-${randomUUID()}`;
    const newId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, oldId, tenantId) }));
    const operationKey = randomUUID();
    await commit(await prepare({ kind: "fact.create", operationKey, principal,
      fact: { ...fact(tenantId, newId, tenantId, "replacement"), supersedesFactId: oldId } }));
    const events = await prisma.eventLog.findMany({ where: { tenantId, operationKey } });
    expect(events.map((row) => row.sourceRef).sort()).toEqual([`fact://${newId}`, `fact://${oldId}`].sort());
    expect(events.every((row) => row.kind === "audit")).toBe(true);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: oldId } })).toBe(0);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } })).validUntil).not.toBeNull();
    const state = await prisma.workingState.findFirstOrThrow({ where: { tenantId, stateKey: "last_event" } });
    expect(state.version).toBe(2n);
    expect(events.find((row) => row.sourceRef === `fact://${newId}`)?.id).toBe(state.sourceEventId);
    expect(await prisma.workingStateRevision.count({ where: { tenantId, operationKey } })).toBe(1);
  }));

  it("moves a fact within one version scope with one audit and one bump", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const operationKey = randomUUID();
    await commitTransfer(await prepareTransfer({ kind: "fact", operationKey, principal,
      fromTenantId: tenantId, toTenantId: tenantId, recordId: id, expectedRevision: 1,
      toScope: { scopeType: "org", scopeId: tenantId, projectId: "new-project" } }));
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, stateKey: "last_event" } })).version).toBe(2n);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).projectId).toBe("new-project");
  }));

  it("bumps both scopes when a fact crosses from org to individual", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const operationKey = randomUUID();
    await commitTransfer(await prepareTransfer({ kind: "fact", operationKey, principal,
      fromTenantId: tenantId, toTenantId: tenantId, recordId: id, expectedRevision: 1,
      toScope: { scopeType: "individual", scopeId: userId } }));
    const events = await prisma.eventLog.findMany({ where: { tenantId, operationKey } });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.scopeType).sort()).toEqual(["individual", "org"]);
    const revisions = await prisma.workingStateRevision.findMany({ where: { tenantId, operationKey } });
    expect(revisions).toHaveLength(2);
    for (const revision of revisions) {
      expect(events.some((event) => event.id === revision.sourceEventId && event.scopeType === revision.scopeType)).toBe(true);
    }
    await drainVectorOutbox({ tenantId });
    expect((await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceTable: "facts", sourceId: id } })).metadataJson)
      .toMatchObject({ scopeType: "individual", scopeId: userId });
  }));

  it("keeps vector provenance when a fact moves projects", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), category: "policy", confidence: 0.9, sourceRef: "manual://note" } }));
    await commitTransfer(await prepareTransfer({ kind: "fact", operationKey: randomUUID(), principal,
      fromTenantId: tenantId, toTenantId: tenantId, recordId: id, expectedRevision: 1,
      toScope: { scopeType: "org", scopeId: tenantId, projectId: "new-project" } }));
    await drainVectorOutbox({ tenantId });
    const vector = await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceTable: "facts", sourceId: id } });
    expect(vector.metadataJson).toMatchObject({ projectId: "new-project", category: "policy",
      confidence: 0.9, sourceRef: "manual://note" });
  }));

  it("rejects a linked fact outside the target scope", async () => fixture(async ({ tenantId, userId, principal }) => {
    const otherId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, otherId, tenantId) }));
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, `fact-${randomUUID()}`, userId),
        scope: { scopeType: "individual", scopeId: userId }, linkedFactId: otherId, linkKind: "derives" } })))
      .rejects.toMatchObject({ code: "FACT_LINK_SCOPE_CONFLICT" });
  }));

  it("auto-supersedes a same-key fact and keeps skip and always-insert write behavior", async () => fixture(async ({ tenantId, principal }) => {
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, firstId, tenantId) }));
    const skipped = await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, `fact-${randomUUID()}`, tenantId), conflictStrategy: "skip_if_similar" } }));
    expect(skipped.changed).toBe(false);
    const replacement = await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: fact(tenantId, secondId, tenantId, "replacement") }));
    expect(replacement.changed).toBe(true);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } })).validUntil).not.toBeNull();
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: secondId } } })).supersedesFactId).toBe(firstId);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: firstId } })).toBe(0);
    const thirdId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, thirdId, tenantId, "parallel"), conflictStrategy: "always_insert" } }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: thirdId } } })).supersedesFactId)
      .toBe(secondId);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: secondId } } })).validUntil)
      .not.toBeNull();
  }));

  it("does not let a connector auto-supersede a human fact", async () => fixture(async ({ tenantId, userId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const connectionId = `connection-${randomUUID()}`;
    await prisma.connection.create({ data: {
      id: connectionId, tenantId, kind: "notion", credentialsEncrypted: "test", createdBy: userId
    } });
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: fact(tenantId, id, tenantId) }));
    const connection = await resolveConnectionPrincipal(tenantId, connectionId);
    await expect(commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal: connection,
      fact: fact(tenantId, `fact-${randomUUID()}`, tenantId, "connector") })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    await expect(commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal: connection,
      fact: { ...fact(tenantId, `fact-${randomUUID()}`, tenantId, "connector"),
        conflictStrategy: "always_insert" } })))
      .rejects.toMatchObject({ code: "CONNECTOR_OWNERSHIP_CONFLICT" });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).validUntil).toBeNull();
  }));

  it("does not rewrite an already-expired superseded fact", async () => fixture(async ({ tenantId, principal }) => {
    const oldId = `fact-${randomUUID()}`;
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, oldId, tenantId), validUntil: expiredAt } }));
    const before = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } });
    await expect(commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, `fact-${randomUUID()}`, tenantId, "new"), supersedesFactId: oldId } })))
      .rejects.toMatchObject({ code: "STALE_FACT_WRITE" });
    const after = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } });
    expect(after.validUntil).toEqual(before.validUntil);
    expect(after.revision).toBe(before.revision);
  }));

  it("keeps a vector for a time-expired fact", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), validUntil: new Date(Date.now() - 60_000).toISOString() } }));
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
  }));

  it("treats equivalent timestamp encodings as a no-op", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const input = { ...fact(tenantId, id, tenantId), validFrom: "2026-01-01T00:00:00.000Z" };
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal, fact: input }));
    const result = await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { ...input, validFrom: "2026-01-01T00:00:00Z" } }));
    expect(result).toMatchObject({ revision: 1, changed: false });
  }));

  it("stores the parsed fact input instead of unknown raw fields", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const prepared = await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...fact(tenantId, id, tenantId), unknownRawField: "discard" } as never });
    expect("unknownRawField" in (prepared.operation as { fact: Record<string, unknown> }).fact).toBe(false);
  }));

  it("retries one deadlocked attempt with the same receipt key after ordered locks", async () => fixture(async ({ tenantId, principal }) => {
    const id = `fact-${randomUUID()}`;
    const operationKey = randomUUID();
    const locks: string[] = [];
    let failures = 0;
    const result = await commit(await prepare({ kind: "fact.create", operationKey, principal,
      fact: fact(tenantId, id, tenantId) }), {
      onLock: (key: string) => { locks.push(key); },
      onStep: (step: string) => {
        if (step === "beforeRow" && failures++ === 0) {
          throw Object.assign(new Error("deadlock"), { code: "40P01" });
        }
      }
    });
    expect(result).toMatchObject({ changed: true, revision: 1 });
    expect(failures).toBe(2);
    expect(locks.length).toBe(6);
    expect(locks.slice(0, 3)).toEqual([...locks.slice(0, 3)].sort());
    expect(await prisma.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(1);
  }));
});

describe("continuity convention lifecycle boundary", () => {
  it("orders equal-timestamp connector conventions by committed write order", async () => fixture(async ({ tenantId, principal }) => {
    const fixed = new Date("2026-10-22T10:00:00.000Z");
    const ids = [`convention-${randomUUID()}`, `convention-${randomUUID()}`];
    await withContinuityClock(() => fixed, async () => {
      for (const [index, id] of ids.entries()) {
        const prepared = await prepareProjectedConvention({ id, tenantId,
          scope: { scopeType: "org", scopeId: tenantId }, key: "deploy.window",
          value: index === 0 ? "Monday" : "Tuesday",
          source: `source://doc-${index}#connection=c${index}`,
          operationKey: randomUUID(), principal });
        await prisma.$transaction((tx) => commitProjectedConvention(prepared, tx));
      }
    });
    const rows = await prisma.convention.findMany({ where: { tenantId, key: "deploy.window" },
      orderBy: { commitOrder: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.updatedAt).toEqual(rows[1]!.updatedAt);
    expect(rows[1]!.commitOrder).toBeGreaterThan(rows[0]!.commitOrder);
  }));
  it("keeps a human convention while detaching and archiving a same-key connector convention", async () => fixture(async ({ tenantId, principal }) => {
    const key = `review.${randomUUID()}`;
    const connectorId = `convention-${randomUUID()}`;
    const humanId = `convention-${randomUUID()}`;
    await prisma.convention.createMany({ data: [
      { id: connectorId, tenantId, scopeType: "org", scopeId: tenantId,
        key, value: "Connector suggestion", source: "source://doc#connection=c1" },
      { id: humanId, tenantId, scopeType: "org", scopeId: tenantId,
        key, value: "Human rule", source: "web-ui" }
    ] });
    const archiveKey = randomUUID();
    await commitConventionLifecycle(await prepareConventionLifecycle({
      kind: "convention.archive", tenantId, conventionId: connectorId,
      operationKey: archiveKey, principal
    }));
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: connectorId } }))
      .toMatchObject({ archivedAt: expect.any(Date), source: `web-ui:detached:${connectorId}` });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: humanId } }))
      .toMatchObject({ archivedAt: null, value: "Human rule" });
    const restoreKey = randomUUID();
    await commitConventionLifecycle(await prepareConventionLifecycle({
      kind: "convention.restore", tenantId, conventionId: connectorId,
      operationKey: restoreKey, principal
    }));
    const laterArchive = randomUUID();
    await commitConventionLifecycle(await prepareConventionLifecycle({
      kind: "convention.archive", tenantId, conventionId: connectorId,
      operationKey: laterArchive, principal
    }));
    const beforeReplay = await prisma.workingState.findFirstOrThrow({ where: {
      tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event"
    } });
    expect(await commitConventionLifecycle(await prepareConventionLifecycle({
      kind: "convention.restore", tenantId, conventionId: connectorId,
      operationKey: restoreKey, principal
    }))).toMatchObject({ alreadyApplied: true });
    expect((await prisma.workingState.findFirstOrThrow({ where: {
      tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event"
    } })).version).toBe(beforeReplay.version);
    expect((await prisma.convention.findUniqueOrThrow({ where: { id: connectorId } })).archivedAt)
      .toBeInstanceOf(Date);
  }));
});

describe("continuity decision and task write boundary", () => {
  it("versions a decision through one receipt, audit, vector and scope bump", async () => fixture(async ({ tenantId, principal }) => {
    const id = `decision-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const create = { id, tenantId, scope, title: "Use a queue", rationale: "Durable retries", status: "open" };
    const first = await writeDecisionForPrincipal(create, principal);
    expect(first).toMatchObject({ revision: 1, changed: true });
    await expect(writeDecisionForPrincipal({ ...create, rationale: "Updated" }, principal))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const second = await writeDecisionForPrincipal({ ...create, rationale: "Updated",
      expectedRevision: 1, operationId: "decision-change" }, principal);
    expect(second).toMatchObject({ revision: 2, changed: true });
    expect(await prisma.decisionRevision.count({ where: { tenantId, decisionId: id } })).toBe(2);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "decisions", sourceId: id } })).toBe(1);
    expect(await prisma.eventLog.count({ where: { tenantId, sourceRef: `decision://${id}`, kind: "audit" } })).toBe(2);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, stateKey: "last_event" } })).version).toBe(2n);
  }));

  it("versions a task and records its retry in continuity_operations", async () => fixture(async ({ tenantId, principal }) => {
    const id = `task-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const create = { id, tenantId, scope, title: "Ship release", status: "open", operationId: "task-start" };
    const first = await writeTaskForPrincipal(create, principal);
    expect(first).toMatchObject({ revision: 1, changed: true });
    const changed = await writeTaskForPrincipal({ ...create, status: "done", expectedRevision: 1,
      operationId: "task-finish" }, principal);
    expect(changed).toMatchObject({ revision: 2, changed: true });
    const retry = await writeTaskForPrincipal({ ...create, status: "done", expectedRevision: 1,
      operationId: "task-finish" }, principal);
    expect(retry).toMatchObject({ revision: 2, alreadyApplied: true });
    expect(await prisma.continuityOperation.count({ where: { tenantId, targetType: "task", targetId: id } })).toBe(2);
    expect(await prisma.taskRevision.count({ where: { tenantId, taskId: id } })).toBe(2);
  }));

  it("copies legacy task receipts without changing their task", async () => fixture(async ({ tenantId, userId }) => {
    const id = `task-${randomUUID()}`;
    const operationKey = `legacy-${randomUUID()}`;
    await prisma.task.create({ data: { id, tenantId, title: "Prior task", status: "done",
      scopeType: "org", scopeId: tenantId, storedBy: userId } });
    await prisma.taskOperation.create({ data: { tenantId, operationKey, taskId: id,
      actorId: userId, payloadHash: "legacy-payload" } });
    await copyTaskOperationReceipts(tenantId);
    await copyTaskOperationReceipts(tenantId);
    expect(await prisma.continuityOperation.findUniqueOrThrow({ where: {
      tenantId_operationKey: { tenantId, operationKey }
    } })).toMatchObject({ targetType: "task", targetId: id, payloadHash: "legacy-payload" });
    expect((await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).status).toBe("done");
  }));
});
