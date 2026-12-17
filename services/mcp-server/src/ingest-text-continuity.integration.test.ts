import { execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { IngestTextOutputSchema } from "@one-brain/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { commit, commitConventionLifecycle, commitRecordDelete, commitRecordLifecycle,
  commitTransfer, drainVectorOutbox, prepare, prepareConventionLifecycle, prepareRecordDelete,
  prepareRecordLifecycle, prepareTransfer, writeDecisionForPrincipal } from "@one-brain/continuity-writes";
import { buildWriteHandlers } from "./handlers-write.js";
import { dispatchToolCall, type ToolRegistry } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

async function holdFactRow(tenantId: string, id: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let ready!: (pid: number) => void;
  const pidReady = new Promise<number>((resolve) => { ready = resolve; });
  const done = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
    const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    ready(row!.pid);
    await released;
  }, { timeout: 30_000 });
  const pid = await Promise.race([pidReady, done.then(() => { throw new Error("The lock holder ended early"); })]);
  return { pid, release, done };
}

async function waitForBlockedBy(pid: number): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [waiter] = await prisma.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiter) return waiter.pid;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Nothing waited on the held lock");
}

describe("extracted text continuity boundary", () => {
  it("reapplies an earlier text ingest after another ingest changes its convention", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-repeat-convention-${suffix}`;
    const actorId = `owner-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const handlers = buildWriteHandlers(claims, { extract: async (content) => ({
      facts: [], decisions: [], tasks: [], conventions: JSON.parse(content), entities: [], edges: []
    }) });
    const ingest = async (content: string) => dispatchToolCall({ tool: "brain_ingest_text", input: {
      tenantId, actorId, scope, content, format: "plaintext"
    } }, handlers as ToolRegistry, { claims });
    const first = JSON.stringify([{ key: "deploy.window", value: "falcon-74" }]);
    const second = JSON.stringify([{ key: "deploy.window", value: "summit-33" }]);
    await ingest(first);
    await ingest(second);
    await ingest(first);
    const convention = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      scopeType: "individual", scopeId: actorId, key: "deploy.window" } });
    expect(convention.value).toBe("falcon-74");
  }, 30_000);

  it("attaches a restated accepted decision as evidence without creating an open copy", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-similar-decision-${suffix}`;
    const actorId = `owner-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const decisionId = `ob-dec-single-write-path-${suffix}`;
    const title = "Single Write Path Decision";
    const existingTitle = "All continuity writes go through packages/continuity-writes";
    const rationale = "All continuity writes go through packages/continuity-writes. The module owns prepare, commit, audit events, receipts, vectors, and scope bumps so every entry point follows the same transaction and history rules. This keeps revision history and agent-visible state consistent across MCP, uploads, web writes, and connector sync.";
    const sourceRef = `ingest://single-write-path-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    await writeDecisionForPrincipal({ id: decisionId, tenantId, title: existingTitle, rationale,
      status: "accepted", scope }, { kind: "user", userId: actorId });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      facts: [], decisions: [{ title, rationale }], tasks: [], conventions: [],
      entities: [], edges: []
    }) });
    const result = IngestTextOutputSchema.parse(await handlers.brain_ingest_text!({ tenantId, actorId, scope,
      content: `${title}: ${rationale}`, format: "plaintext", sourceRef }));
    expect(result.ids.decisions).toEqual([decisionId]);
    expect(await prisma.decision.findMany({ where: { tenantId, scopeType: "org",
      scopeId: tenantId }, select: { id: true, status: true, revision: true } }))
      .toEqual([{ id: decisionId, status: "accepted", revision: 1 }]);
    const evidence = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
      resourceType: "decision", resourceId: decisionId,
      eventType: "knowledge.decision_evidence_attached" } });
    expect(await prisma.eventLink.findFirstOrThrow({ where: { tenantId,
      eventId: evidence.id, targetRef: sourceRef } })).toMatchObject({ linkType: "evidence" });
    const version = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
    await handlers.brain_ingest_text!({ tenantId, actorId, scope,
      content: `${title}: ${rationale}`, format: "plaintext", sourceRef });
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.decision_evidence_attached" } })).toBe(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } })).version)
      .toBe(version.version);
  }, 30_000);
  it("recreates a person's deleted convention when the same text is ingested again", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-deleted-convention-${suffix}`;
    const actorId = `owner-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      facts: [], decisions: [], tasks: [],
      conventions: [{ key: "deploy.window", value: "glacier-37" }],
      entities: [], edges: []
    }) });
    const ingest = () => handlers.brain_ingest_text!({ tenantId, actorId,
      scope, content: "Deploy during glacier-37", format: "plaintext",
      sourceRef: "ingest://review-handbook" });
    await ingest();
    const original = await prisma.convention.findFirstOrThrow({ where: {
      tenantId, scopeType: "individual", scopeId: actorId, key: "deploy.window",
    } });
    await commitRecordDelete(await prepareRecordDelete({ kind: "convention", tenantId,
      recordId: original.id, operationKey: `web:convention:delete:${suffix}`,
      principal: { kind: "user", userId: actorId } }));
    const tombstone = await prisma.conventionRevision.findFirstOrThrow({ where: {
      tenantId, conventionId: original.id,
    }, orderBy: { captureSeq: "desc" } });
    expect(tombstone.captureKind).toBe("delete");
    await ingest();
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: original.id } }))
      .toMatchObject({ scopeType: "individual", scopeId: actorId,
        value: "glacier-37", archivedAt: null });
    const latest = await prisma.conventionRevision.findFirstOrThrow({ where: {
      tenantId, conventionId: original.id,
    }, orderBy: { captureSeq: "desc" } });
    expect(latest.captureKind).toBe("write");
    expect(latest.captureSeq).toBeGreaterThan(tombstone.captureSeq);
  }, 30_000);

  it("keeps ingesting after a linked source fact is hard-deleted", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-deleted-link-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const adminId = `admin-${suffix}`;
    const baseId = `f391-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: adminId, email: `${adminId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: ownerId, role: "owner" },
      { tenantId, userId: adminId, role: "admin" }
    ] });
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: { kind: "user", userId: ownerId },
      fact: { id: baseId, tenantId, scope, key: "deploy.region",
        valueJson: { value: "us-east" }, confidence: 0.8 } }));
    let extractedValue = "eu-west";
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: adminId, tenant_id: tenantId, roles: ["admin"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      facts: [{ key: "deploy.region", value: extractedValue, confidence: 0.9 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: []
    }) });
    const ingest = () => handlers.brain_ingest_text!({ tenantId, actorId: adminId,
      scope, content: `Deploy region ${extractedValue}`, format: "plaintext" });
    await ingest();
    const extracted = await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "deploy.region", id: { not: baseId } } });
    expect(extracted).toMatchObject({ supersedesFactId: baseId, linkedFactId: baseId });
    const beforeDelete = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
    const operationKey = randomUUID();
    await commit(await prepare({ kind: "fact.delete", tenantId, factId: baseId,
      expectedRevision: (await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: baseId } } })).revision, operationKey,
      principal: { kind: "user", userId: ownerId } }));
    expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: baseId } } })).toBeNull();
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: extracted.id } } })).toMatchObject({ supersedesFactId: null,
      linkedFactId: null, linkKind: null, revision: extracted.revision + 1 });
    expect(await prisma.factRevision.count({ where: { tenantId, factId: extracted.id } })).toBe(2);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } })).version)
      .toBe(beforeDelete.version + 1n);
    expect(await prisma.eventLog.count({ where: { tenantId, operationKey } })).toBe(2);
    extractedValue = "ap-south";
    await ingest();
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: extracted.id } } })).toMatchObject({ valueJson: { value: "ap-south" },
      supersedesFactId: null, linkedFactId: null, linkKind: null });
  }, 30_000);

  it("continues org ingestion after a person moves an extracted convention", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-moved-convention-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const adminId = `admin-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: adminId, email: `${adminId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: ownerId, role: "owner" },
      { tenantId, userId: adminId, role: "admin" }
    ] });
    let value = "First";
    const extract = async () => ({ facts: [{ key: "release.owner", value,
      confidence: 0.9 }], decisions: [], tasks: [],
      conventions: [{ key: "review.required", value }], entities: [], edges: [] });
    const ingest = (actorId: string, role: string) => {
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: actorId, tenant_id: tenantId, roles: [role],
        scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: `${actorId}-${suffix}` };
      return buildWriteHandlers(claims, { extract }).brain_ingest_text!({ tenantId,
        actorId, scope, content: `Review policy ${value}`, format: "plaintext",
        sourceRef: actorId === adminId ? "ingest://another-note" : "ingest://text" });
    };
    await ingest(ownerId, "owner");
    const moved = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "review.required", scopeType: "org" } });
    await commitTransfer(await prepareTransfer({ kind: "convention", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: moved.id,
      toScope: { scopeType: "individual", scopeId: ownerId },
      operationKey: `web:convention:transfer:${suffix}`,
      principal: { kind: "user", userId: ownerId } }));
    const detached = await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } });
    value = "Second";
    await ingest(adminId, "admin");
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } }))
      .toMatchObject({ scopeType: "individual", scopeId: ownerId,
        value: detached.value, updatedAt: detached.updatedAt });
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner",
      scopeType: "org", validUntil: null } })).toMatchObject({ valueJson: { value: "Second" } });
  }, 30_000);

  it("skips moved extracted records while updating the remaining org claim", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-moved-records-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const adminId = `admin-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: adminId, email: `${adminId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: ownerId, role: "owner" },
      { tenantId, userId: adminId, role: "admin" }
    ] });
    let value = "First";
    const extract = async () => ({
      facts: [{ key: "release.owner", value, confidence: 0.9 },
        { key: "rollout.stage", value, confidence: 0.9 }],
      decisions: [{ title: "Use database", rationale: value }],
      tasks: [{ title: "Migrate database", status: "open" as const }],
      conventions: [], entities: [], edges: []
    });
    const ingest = (actorId: string, role: string) => {
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: actorId, tenant_id: tenantId, roles: [role],
        scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: `${actorId}-${suffix}` };
      return buildWriteHandlers(claims, { extract }).brain_ingest_text!({ tenantId,
        actorId, scope, content: `Database policy ${value}`, format: "plaintext",
        sourceRef: actorId === adminId ? "ingest://another-note" : "ingest://text" });
    };
    await ingest(ownerId, "owner");
    const fact = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner" } });
    const decision = await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Use database" } });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Migrate database" } });
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: fact.id, expectedRevision: fact.revision,
      toScope: { scopeType: "individual", scopeId: ownerId },
      operationKey: `web:fact:transfer:${suffix}`,
      principal: { kind: "user", userId: ownerId } }));
    await prisma.decision.update({ where: { tenantId_id: { tenantId, id: decision.id } },
      data: { scopeType: "individual", scopeId: ownerId, storedBy: ownerId } });
    await prisma.task.update({ where: { tenantId_id: { tenantId, id: task.id } },
      data: { scopeType: "individual", scopeId: ownerId, storedBy: ownerId } });
    const movedFact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: fact.id } } });
    const movedDecision = await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } });
    const movedTask = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } });
    value = "Second";
    await ingest(adminId, "admin");
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: fact.id } } })).toMatchObject({ scopeType: "individual", scopeId: ownerId,
        valueJson: movedFact.valueJson, revision: movedFact.revision });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } })).toMatchObject({ scopeType: "individual", scopeId: ownerId,
        rationale: movedDecision.rationale, revision: movedDecision.revision });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } })).toMatchObject({ scopeType: "individual", scopeId: ownerId,
        status: movedTask.status, revision: movedTask.revision });
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "rollout.stage",
      scopeType: "org", validUntil: null } })).toMatchObject({ valueJson: { value: "Second" } });
  }, 30_000);

  it("preserves accepted decisions and does not revive archived decisions or conventions", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-text-lifecycle-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const principal = { kind: "user" as const, userId: actorId };
    let acceptedRationale = "Initial reason";
    let archivedRationale = "Original reason";
    let conventionValue = "Friday";
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      facts: [],
      decisions: [{ title: "Ship weekly digest", rationale: acceptedRationale },
        { title: "Archive this choice", rationale: archivedRationale }],
      tasks: [], conventions: [{ key: "archive.rule", value: conventionValue }],
      entities: [], edges: []
    }) });
    const ingest = () => handlers.brain_ingest_text!({ tenantId, actorId, scope,
      content: `Digest ${acceptedRationale} ${archivedRationale} ${conventionValue}`,
      format: "plaintext" });
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    await ingest();
    const acceptedId = `ing_dec_${createHash("sha256")
      .update(`${tenantId}:org:${tenantId}:Ship weekly digest`).digest("hex").slice(0, 16)}`;
    const archivedId = `ing_dec_${createHash("sha256")
      .update(`${tenantId}:org:${tenantId}:Archive this choice`).digest("hex").slice(0, 16)}`;
    await dispatchToolCall({ tool: "brain_record_decision", input: { id: acceptedId,
      tenantId, scope, title: "Ship weekly digest", rationale: "Human review",
      status: "accepted", expectedRevision: 1, operationId: `accept-${suffix}` } },
    undefined, { claims });
    await commitRecordLifecycle(await prepareRecordLifecycle({ kind: "decision.archive",
      tenantId, recordId: archivedId, expectedRevision: 1,
      operationKey: `archive-decision-${suffix}`, principal }));
    const convention = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "archive.rule", source: "ingest://text" } });
    await commitConventionLifecycle(await prepareConventionLifecycle({ kind: "convention.archive",
      tenantId, conventionId: convention.id, operationKey: `archive-convention-${suffix}`,
      principal }));
    acceptedRationale = "Re-extracted reason";
    archivedRationale = "Re-extracted archived reason";
    conventionValue = "Monday";
    await ingest();
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: acceptedId } } })).toMatchObject({ status: "accepted",
        rationale: "Re-extracted reason" });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: archivedId } } })).toMatchObject({ status: "archived",
        rationale: "Original reason" });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: convention.id } }))
      .toMatchObject({ value: "Friday", archivedAt: expect.any(Date) });
    expect(await prisma.vectorRecord.count({ where: { tenantId,
      sourceTable: "decisions", sourceId: archivedId } })).toBe(0);
  }, 30_000);

  it("versions each extracted record once and converges after an identical retry", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-text-boundary-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: `ingest-text-${suffix}` };
    let conventionValue = "Require approval";
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      facts: [{ key: "billing.provider", value: "Acme", confidence: 0.9 }],
      decisions: [{ title: "Use Acme", rationale: "It passed review" }],
      tasks: [{ title: "Migrate billing", status: "open" }],
      conventions: [{ key: "release.review", value: conventionValue }],
      entities: [], edges: []
    }) });
    const ingest = () => handlers.brain_ingest_text!({ tenantId, actorId, scope,
      content: "Use Acme for billing, migrate it, and require approval.", format: "plaintext" });
    const resume = async () => (await dispatchToolCall({ tool: "brain_resume_state",
      input: { tenantId, scope } }, undefined, { claims })).output as { stateVersion: string };

    await prisma.tenant.create({ data: { id: tenantId, name: "Ingest text boundary fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    try {
      const before = await resume();
      expect(before.stateVersion).toBe(`individual:${actorId}:v0`);
      await expect(handlers.brain_ingest_text!({ tenantId, actorId: "different-actor", scope,
        content: "Pretend to be another actor", format: "plaintext" }))
        .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
      expect((await resume()).stateVersion).toBe(before.stateVersion);
      const output = await ingest() as { ids: { facts: string[]; decisions: string[]; tasks: string[] } };
      expect(output.ids.facts).toHaveLength(1);
      expect(output.ids.decisions).toHaveLength(1);
      expect(output.ids.tasks).toHaveLength(1);
      const after = await resume();
      expect(after.stateVersion).toBe(`individual:${actorId}:v1`);
      await ingest();
      expect((await resume()).stateVersion).toBe(after.stateVersion);

      const events = await prisma.eventLog.findMany({
        where: { tenantId, eventType: { startsWith: "knowledge." } }, select: { id: true, eventType: true }
      });
      expect(events.map((event) => event.eventType).sort()).toEqual([
        "knowledge.convention_created", "knowledge.decision_created",
        "knowledge.fact_created", "knowledge.task_extracted"
      ]);
      const diff = (await dispatchToolCall({ tool: "brain_state_diff", input: {
        tenantId, scope, fromVersion: before.stateVersion, toVersion: after.stateVersion
      } }, undefined, { claims })).output as { changes: Array<{ key: string }> };
      expect(diff.changes.map((change) => change.key).sort()).toEqual(events.map((event) => event.id).sort());

      conventionValue = "Require two approvals";
      await ingest();
      expect((await resume()).stateVersion).toBe(`individual:${actorId}:v2`);
      const handoff = (await dispatchToolCall({ tool: "brain_handoff_state",
        input: { tenantId, scope } }, undefined, { claims })).output as {
          conventions: Array<{ key: string; value: string }>
        };
      expect(handoff.conventions).toContainEqual(expect.objectContaining({
        key: "release.review", value: "Require two approvals"
      }));

      const conflictTitle = "Choose fallback";
      const conflictId = `ing_dec_${createHash("sha256")
        .update(`${tenantId}:${scope.scopeType}:${scope.scopeId}:${conflictTitle}`)
        .digest("hex").slice(0, 16)}`;
      await prisma.decision.create({ data: {
        id: conflictId, tenantId, scopeType: "org", scopeId: tenantId,
        title: conflictTitle, rationale: "Existing shared choice", status: "accepted"
      } });
      const partialHandlers = buildWriteHandlers(claims, { extract: async () => ({
        facts: [{ key: "billing.fallback", value: "Other", confidence: 0.9 }],
        decisions: [{ title: conflictTitle, rationale: "New private choice" }],
        tasks: [{ title: "Test fallback", status: "open" }],
        conventions: [{ key: "fallback.review", value: "Require test" }],
        entities: [], edges: []
      }) });
      const retryPartial = () => partialHandlers.brain_ingest_text!({ tenantId, actorId, scope,
        content: "Use fallback after review", format: "plaintext" });
      await expect(retryPartial()).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect((await resume()).stateVersion).toBe(`individual:${actorId}:v2`);
      expect(await prisma.fact.count({ where: { tenantId, key: "billing.fallback" } })).toBe(0);
      expect(await prisma.task.count({ where: { tenantId, title: "Test fallback" } })).toBe(0);
      await prisma.decision.delete({ where: { tenantId_id: { tenantId, id: conflictId } } });
      await retryPartial();
      expect((await resume()).stateVersion).toBe(`individual:${actorId}:v3`);
      expect(await prisma.eventLog.count({ where: { tenantId, eventType: "knowledge.fact_created" } })).toBe(2);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.taskOperation.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.commitment.deleteMany({ where: { tenantId } });
      await prisma.convention.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
    }
  }, 30_000);

  it("brain_ingest_text finishes when a vector job deadlocks with it", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `ingest-deadlock-${suffix}`;
    const actorId = `owner-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const value = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu";
    const factId = (key: string) => `ing_fact_${createHash("sha256")
      .update(`${tenantId}:org:${tenantId}:${key}`).digest("hex").slice(0, 16)}`;
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    let extracted: { facts: Array<{ key: string; value: string; confidence: number }>;
      entities: Array<{ type: "service"; name: string; attrs: Record<string, unknown> }>;
      edges: Array<{ from: string; to: string; kind: string }> } = { facts: [], entities: [], edges: [] };
    const handlers = buildWriteHandlers(claims, { extract: async () => ({
      ...extracted, decisions: [], tasks: [], conventions: [] }) });
    const ingest = (next: typeof extracted) => {
      extracted = next;
      return dispatchToolCall({ tool: "brain_ingest_text", input: {
        tenantId, actorId, scope, content: "Billing notes", format: "plaintext"
      } }, handlers as ToolRegistry, { claims });
    };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
    try {
      await ingest({ facts: [{ key: "billing.alpha", value, confidence: 0.9 }], entities: [], edges: [] });
      await drainVectorOutbox({ tenantId });
      await ingest({ facts: [{ key: "billing.beta", value, confidence: 0.9 }], entities: [], edges: [] });
      const holder = await holdFactRow(tenantId, factId("billing.beta"));
      const drain = drainVectorOutbox({ tenantId, maxJobs: 1 });
      const jobPid = await waitForBlockedBy(holder.pid);
      const write = ingest({
        facts: [{ key: "billing.alpha", value: "rewritten", confidence: 0.9 },
          { key: "billing.beta", value, confidence: 0.9 }],
        entities: [{ type: "service", name: "billing-api", attrs: {} },
          { type: "service", name: "ledger", attrs: {} }],
        edges: [{ from: "billing-api", to: "ledger", kind: "calls" }]
      });
      await waitForBlockedBy(jobPid);
      holder.release();
      await holder.done;
      const [written, drained] = await Promise.allSettled([write, drain]);
      expect(drained).toEqual({ status: "fulfilled", value: { processed: 1, failed: 0 } });
      expect(written).toMatchObject({ status: "fulfilled" });
      expect(await prisma.fact.findMany({ where: { tenantId }, orderBy: { key: "asc" },
        select: { key: true, valueJson: true } })).toEqual([
        { key: "billing.alpha", valueJson: { value: "rewritten" } },
        { key: "billing.beta", valueJson: { value } }
      ]);
      expect(await prisma.entity.count({ where: { tenantId } })).toBe(2);
      expect(await prisma.entityEdge.count({ where: { tenantId } })).toBe(1);
      expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
        sourceId: factId("billing.beta") } })).toBe(1);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.entityEdge.deleteMany({ where: { tenantId } });
      await prisma.entity.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.convention.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
      await prisma.user.delete({ where: { id: actorId } });
    }
  }, 30_000);
});
