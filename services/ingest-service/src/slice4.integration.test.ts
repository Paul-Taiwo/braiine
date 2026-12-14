import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { drainVectorOutbox, withContinuityClock } from "@one-brain/continuity-writes";
import { appendEventLog, ensureTenant, insertMemoryEvent, prisma } from "./db.js";
import { enqueueConsolidation, processConsolidationQueue } from "./consolidator.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

async function identity() {
  const suffix = randomUUID();
  const tenantId = `slice4-${suffix}`;
  const userId = `slice4-user-${suffix}`;
  await ensureTenant(tenantId);
  await prisma.user.create({ data: { id: userId, email: `${suffix}@slice4.test` } });
  await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
  return { tenantId, userId, scope: { scopeType: "org" as const, scopeId: tenantId } };
}

describe("slice 4 event projection", () => {
  it("leaves a legacy null-kind command unprojected and marks its job uncertain", async () => {
    const { tenantId, userId, scope } = await identity();
    const eventId = `legacy-${randomUUID()}`;
    const factId = `fact-${randomUUID()}`;
    await prisma.eventLog.create({ data: { id: eventId, tenantId,
      scopeType: scope.scopeType, scopeId: scope.scopeId,
      eventType: "fact.recorded", kind: null, actorId: userId,
      payloadJson: { id: factId, key: "legacy.pending", valueJson: { value: "ready" } },
      idempotencyKey: `legacy-key-${randomUUID()}` } });
    await prisma.projectionJob.create({ data: { id: randomUUID(), tenantId, eventId,
      status: "pending", availableAt: new Date(0) } });

    expect(await processConsolidationQueue({ tenantId, eventId, maxJobs: 1 })).toBe(0);
    expect(await prisma.projectionJob.findUniqueOrThrow({ where: { tenantId_eventId: {
      tenantId, eventId,
    } } })).toMatchObject({ status: "dead", lastError: expect.stringMatching(/^PROJECTION_UNCERTAIN: /) });
    expect(await prisma.fact.count({ where: { tenantId, id: factId } })).toBe(0);
  });

  it("commits a memory-event fact, audit, vector scope and version with its projection receipt", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `fact-${randomUUID()}`;
    const event = { id: `memory-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.fact", valueJson: { value: "ready" } },
      idempotencyKey: `memory-key-${randomUUID()}` };
    expect(await insertMemoryEvent(event)).toMatchObject({ id: event.id, inserted: true });
    expect(await insertMemoryEvent(event)).toMatchObject({ id: event.id, inserted: false });
    const marker = await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(marker.projectedAt).not.toBeNull();
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(1);
    await drainVectorOutbox({ tenantId });
    const vector = await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceTable: "facts", sourceId: id } });
    expect(vector.metadataJson).toMatchObject({ scopeType: "org", scopeId: tenantId });
    expect(await prisma.eventLog.count({ where: { tenantId, kind: "audit", sourceRef: `fact://${id}` } })).toBe(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).version).toBe(1n);
  });

  it("projects command events once and never projects audit events", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `fact-${randomUUID()}`;
    const event = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.command", valueJson: { value: "ready" } },
      idempotencyKey: `command-key-${randomUUID()}` });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    expect((await prisma.eventLog.findUniqueOrThrow({ where: { id: event.id } })).kind).toBe("command");
    const audit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", sourceRef: `fact://${id}` } });
    const version = (await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).version;
    await enqueueConsolidation({ tenantId, eventId: audit.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: audit.id, maxJobs: 1 })).toBe(0);
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).version).toBe(version);
  });

  it("uses the injected clock for write and projection timestamps", async () => {
    const { tenantId, userId, scope } = await identity();
    const instant = new Date("2026-10-16T10:00:00.000Z");
    const id = `fact-${randomUUID()}`;
    await withContinuityClock(() => instant, async () => {
      await insertMemoryEvent({ id: `memory-${randomUUID()}`, tenantId, actorId: userId, scope,
        eventType: "fact.recorded", payloadJson: { id, key: "slice4.clock", valueJson: { value: "ready" } },
        idempotencyKey: `memory-key-${randomUUID()}` });
      await drainVectorOutbox({ tenantId });
    });
    const vector = await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceTable: "facts", sourceId: id } });
    const event = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", sourceRef: `fact://${id}` } });
    const factHistory = await prisma.factRevision.findFirstOrThrow({ where: { tenantId, factId: id },
      orderBy: { captureSeq: "desc" } });
    const scopeHistory = await prisma.workingStateRevision.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId },
      orderBy: { version: "desc" } });
    expect((event.provenanceJson as { capturedAt: string }).capturedAt).toBe(instant.toISOString());
    expect((vector.metadataJson as { updatedAt: string }).updatedAt).toBe(instant.toISOString());
    expect(factHistory.capturedAt.toISOString()).toBe(instant.toISOString());
    expect(scopeHistory.capturedAt.toISOString()).toBe(instant.toISOString());
  });

  it("rejects a memory-event retry that changes the command payload", async () => {
    const { tenantId, userId, scope } = await identity();
    const event = { id: `memory-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id: `fact-${randomUUID()}`, key: "slice4.retry", valueJson: { value: "first" } },
      idempotencyKey: `memory-key-${randomUUID()}` };
    await insertMemoryEvent(event);
    await expect(insertMemoryEvent({ ...event, payloadJson: { ...event.payloadJson, valueJson: { value: "changed" } } }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("rejects a command retry that changes the command payload", async () => {
    const { tenantId, userId, scope } = await identity();
    const event = { id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id: `fact-${randomUUID()}`, key: "slice4.retry", valueJson: { value: "first" } },
      idempotencyKey: `command-key-${randomUUID()}` };
    await appendEventLog(event);
    await expect(appendEventLog({ ...event, payloadJson: { ...event.payloadJson, valueJson: { value: "changed" } } }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("projects a queued convention as one audited scope change", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `conv-${randomUUID()}`;
    const event = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "convention.recorded", payloadJson: { id, key: "review.required", value: "yes" },
      idempotencyKey: `command-key-${randomUUID()}` });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    const convention = await prisma.convention.findFirstOrThrow({ where: { tenantId, key: "review.required", source: "tool://brain_capture_event" } });
    expect(convention).toMatchObject({ key: "review.required", value: "yes" });
    const audits = await prisma.eventLog.findMany({ where: { tenantId, kind: "audit", sourceRef: `convention://${convention.id}` } });
    expect(audits).toHaveLength(1);
    const revision = await prisma.workingStateRevision.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } });
    expect(revision).toMatchObject({ operationKey: `projection:${event.id}`, sourceEventId: audits[0]?.id });
  });

  it("projects a generic command through an audit event", async () => {
    const { tenantId, userId, scope } = await identity();
    const command = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "note.recorded", payloadJson: { text: "Review outcome" },
      idempotencyKey: `command-key-${randomUUID()}` });
    await enqueueConsolidation({ tenantId, eventId: command.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 })).toBe(1);
    const audit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", sourceRef: `event://${command.id}` } });
    const state = await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } });
    expect(state.sourceEventId).toBe(audit.id);
    expect((await prisma.workingStateRevision.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).operationKey)
      .toBe(`projection:${command.id}`);
  });

  it("does not bump a task when another authorized actor repeats the same state", async () => {
    const { tenantId, userId, scope } = await identity();
    const adminId = `admin-${randomUUID()}`;
    await prisma.user.create({ data: { id: adminId, email: `${adminId}@slice4.test` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: adminId, role: "admin" } });
    const id = `task-${randomUUID()}`;
    const base = { tenantId, scope, eventType: "task.recorded",
      payloadJson: { id, title: "Rotate signing keys", status: "open" } };
    await insertMemoryEvent({ ...base, id: `memory-${randomUUID()}`, actorId: userId,
      idempotencyKey: `memory-key-${randomUUID()}` });
    await insertMemoryEvent({ ...base, id: `memory-${randomUUID()}`, actorId: adminId,
      payloadJson: { ...base.payloadJson, expectedRevision: 1 },
      idempotencyKey: `memory-key-${randomUUID()}` });
    expect((await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).revision).toBe(1);
    expect((await prisma.workingState.findFirstOrThrow({ where: { tenantId, scopeType: "org", scopeId: tenantId } })).version)
      .toBe(1n);
  });

  it("rejects a convention command that reuses an id in another scope", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `conv-${randomUUID()}`;
    for (const [index, nextScope] of [scope, { scopeType: "individual" as const, scopeId: userId }].entries()) {
      const command = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId,
        scope: nextScope, eventType: "convention.recorded",
        payloadJson: { id, key: "review.required", value: index ? "no" : "yes" },
        idempotencyKey: `command-key-${randomUUID()}` });
      await enqueueConsolidation({ tenantId, eventId: command.id }, { processImmediately: false });
      expect(await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 })).toBe(index ? 0 : 1);
      if (index) {
        expect(await prisma.projectionJob.findFirstOrThrow({ where: { tenantId, eventId: command.id } }))
          .toMatchObject({ status: "dead", lastError: expect.stringContaining("VERSION_CONFLICT") });
      }
    }
  });

  it("recovers a command whose queue enqueue was dropped", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `fact-${randomUUID()}`;
    const command = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.outbox", valueJson: { value: "ready" } },
      idempotencyKey: `command-key-${randomUUID()}` });
    expect(await prisma.continuityOutbox.findFirst({ where: { tenantId, queueName: "projection", jobKey: command.id } }))
      .toMatchObject({ status: "pending" });
    expect(await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 })).toBe(1);
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(1);
    expect(await prisma.continuityOutbox.findFirst({ where: { tenantId, queueName: "projection", jobKey: command.id } }))
      .toMatchObject({ status: "sent" });
  });

  it("isolates the same convention command id across tenants", async () => {
    const identities = [await identity(), await identity()];
    const id = `conv-${randomUUID()}`;
    for (const { tenantId, userId, scope } of identities) {
      const command = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
        eventType: "convention.recorded", payloadJson: { id, key: "review.required", value: tenantId },
        idempotencyKey: `command-key-${randomUUID()}` });
      expect(await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 })).toBe(1);
    }
    const rows = await prisma.convention.findMany({ where: { tenantId: { in: identities.map((item) => item.tenantId) },
      key: "review.required", source: "tool://brain_capture_event" } });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).not.toBe(rows[1]?.id);
  });

  it("does not project a tool-call audit event", async () => {
    const { tenantId, userId, scope } = await identity();
    const event = await appendEventLog({ id: `tool-${randomUUID()}`, tenantId, actorId: userId, scope,
      kind: "audit", eventType: "tool_call.start", payloadJson: { tool: "brain_search" },
      idempotencyKey: `tool-key-${randomUUID()}` });
    expect((await prisma.eventLog.findUniqueOrThrow({ where: { id: event.id } })).kind).toBe("audit");
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "projection", jobKey: event.id } })).toBe(0);
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(0);
    expect(await prisma.workingState.count({ where: { tenantId } })).toBe(0);
  });

  it("persists the stale queued fact revision code", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `fact-${randomUUID()}`;
    await prisma.fact.create({ data: { id, tenantId, scopeType: "org", scopeId: tenantId,
      key: "slice4.stale", valueJson: { value: "current" }, storedBy: userId } });
    const command = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.stale",
        valueJson: { value: "stale" }, expectedRevision: 0 },
      idempotencyKey: `command-key-${randomUUID()}` });
    await processConsolidationQueue({ tenantId, eventId: command.id, maxJobs: 1 });
    const job = await prisma.projectionJob.findUniqueOrThrow({ where: { tenantId_eventId: {
      tenantId, eventId: command.id } } });
    expect(job.status).toBe("dead");
    expect(job.lastError).toMatch(/^VERSION_CONFLICT: /);
  });

  it("retries an update that arrives before its create", async () => {
    const { tenantId, userId, scope } = await identity();
    const id = `fact-${randomUUID()}`;
    const update = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.order",
        valueJson: { value: "new" }, expectedRevision: 1 },
      idempotencyKey: `command-key-${randomUUID()}` });
    await processConsolidationQueue({ tenantId, eventId: update.id, maxJobs: 1 });
    expect(await prisma.projectionJob.findUniqueOrThrow({ where: { tenantId_eventId: {
      tenantId, eventId: update.id } } })).toMatchObject({ status: "failed",
      lastError: expect.stringMatching(/^VERSION_CONFLICT: /) });
    const create = await appendEventLog({ id: `command-${randomUUID()}`, tenantId, actorId: userId, scope,
      eventType: "fact.recorded", payloadJson: { id, key: "slice4.order", valueJson: { value: "old" } },
      idempotencyKey: `command-key-${randomUUID()}` });
    expect(await processConsolidationQueue({ tenantId, eventId: create.id, maxJobs: 1 })).toBe(1);
    await prisma.projectionJob.update({ where: { tenantId_eventId: { tenantId, eventId: update.id } },
      data: { availableAt: new Date(0) } });
    expect(await processConsolidationQueue({ tenantId, eventId: update.id, maxJobs: 1 })).toBe(1);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toMatchObject({ value: "new" });
  });
});
