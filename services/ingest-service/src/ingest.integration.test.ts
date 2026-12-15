import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  appendEventLink,
  appendEventLog as appendEventLogRaw,
  insertMemoryEvent as insertMemoryEventRaw,
  queryMemoryEvents,
  listConventions,
  prisma
} from "./db.js";
import { upsertDecision, upsertFact, upsertTask, taskOperationOptions } from "@one-brain/continuity-writes/test-fixtures";
import { drainVectorOutbox } from "@one-brain/continuity-writes";
import { ensureTenant } from "./db.js";
import { enqueueConsolidation, getProjectionFreshnessLagMs, getProjectionQueueStats, processConsolidationQueue } from "./consolidator.js";

async function ensureEventActor(tenantId: string, actorId: string): Promise<void> {
  await ensureTenant(tenantId);
  await prisma.user.createMany({ data: [{ id: actorId, email: `${actorId}@projection.test` }], skipDuplicates: true });
  await prisma.userTenantMembership.createMany({ data: [{ userId: actorId, tenantId, role: "owner" }], skipDuplicates: true });
}

async function appendEventLog(event: Parameters<typeof appendEventLogRaw>[0]) {
  const actorId = event.actorId ?? `projection-owner-${event.tenantId}`;
  await ensureEventActor(event.tenantId, actorId);
  return appendEventLogRaw({ ...event, actorId });
}

async function insertMemoryEvent(event: Parameters<typeof insertMemoryEventRaw>[0], options?: Parameters<typeof insertMemoryEventRaw>[1]) {
  const actorId = event.actorId ?? `projection-owner-${event.tenantId}`;
  await ensureEventActor(event.tenantId, actorId);
  await prisma.memoryEvent.updateMany({ where: { id: event.id, tenantId: event.tenantId, actorId: null },
    data: { actorId } });
  return insertMemoryEventRaw({ ...event, actorId }, options);
}

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });
});

describe("ingest DB writes", () => {
  it("projects queued decisions and tasks into the event's individual scope", async () => {
    const tenantId = `tenant-queued-scope-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId, projectId: "deployment" };
    const decisionId = `decision-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    const events = [
      { eventType: "decision.created", payloadJson: { id: decisionId, title: "Private deployment choice", status: "accepted" } },
      { eventType: "task.created", payloadJson: { id: taskId, title: "Private deployment task", status: "open" } }
    ];
    for (const event of events) {
      const logged = await appendEventLog({
        id: `evt-${randomUUID()}`, tenantId, actorId, scope,
        ...event, idempotencyKey: `idem-${randomUUID()}`
      });
      await enqueueConsolidation({ tenantId, eventId: logged.id }, { processImmediately: false });
      expect(await processConsolidationQueue({ tenantId, eventId: logged.id, maxJobs: 1 })).toBe(1);
    }
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ scopeType: "individual", scopeId: actorId, projectId: "deployment" });
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "decisions", sourceId: decisionId } })).toBe(1);
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: taskId } } }))
      .toMatchObject({ scopeType: "individual", scopeId: actorId, projectId: "deployment" });
  });

  it("does not let cross-scope queued events overwrite a decision or task", async () => {
    const tenantId = `tenant-queued-scope-conflict-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const intruderId = `intruder-${randomUUID()}`;
    const ownerScope = { scopeType: "individual" as const, scopeId: ownerId, projectId: "deployment" };
    const intruderScope = { scopeType: "individual" as const, scopeId: intruderId, projectId: "deployment" };
    const decisionId = `decision-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    await upsertDecision({ id: decisionId, tenantId, scope: ownerScope, title: "Keep private choice", status: "accepted" });
    await upsertTask({ id: taskId, tenantId, scope: ownerScope, title: "Keep private task", status: "open" });
    for (const event of [
      { eventType: "decision.updated", payloadJson: { id: decisionId, title: "Hijacked choice", status: "rejected", expectedRevision: 1 } },
      { eventType: "task.updated", payloadJson: { id: taskId, title: "Hijacked task", status: "done", expectedRevision: 1 } }
    ]) {
      const logged = await appendEventLog({
        id: `evt-${randomUUID()}`, tenantId, actorId: intruderId, scope: intruderScope,
        ...event, idempotencyKey: `idem-${randomUUID()}`
      });
      await enqueueConsolidation({ tenantId, eventId: logged.id }, { processImmediately: false });
      expect(await processConsolidationQueue({ tenantId, eventId: logged.id, maxJobs: 1 })).toBe(0);
      expect((await prisma.projectionJob.findUniqueOrThrow({
        where: { tenantId_eventId: { tenantId, eventId: logged.id } }
      })).status).toBe("dead");
    }
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ title: "Keep private choice", status: "accepted", scopeId: ownerId });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: taskId } } }))
      .toMatchObject({ title: "Keep private task", status: "open", scopeId: ownerId, revision: 1 });
  });

  it("does not replay an older queued decision over a later update", async () => {
    const tenantId = `tenant-queued-decision-retry-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "billing" };
    const decisionId = `decision-${randomUUID()}`;
    const first = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", scope,
      eventType: "decision.created",
      payloadJson: { id: decisionId, title: "Invoice replay", rationale: "Wait for IDs", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    });
    const second = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-b", scope,
      eventType: "decision.updated",
      payloadJson: { id: decisionId, title: "Invoice replay", rationale: "IDs verified", status: "accepted", expectedRevision: 1 },
      idempotencyKey: `idem-${randomUUID()}`
    });
    for (const event of [first, second]) {
      await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
      expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    }
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: first.id } },
      data: { status: "failed", availableAt: new Date(Date.now() - 1_000), finishedAt: null }
    });
    expect(await processConsolidationQueue({ tenantId, eventId: first.id, maxJobs: 1 })).toBe(1);
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ rationale: "IDs verified", status: "accepted", revision: 2 });
  });

  it("rolls back a queued decision, vector, and receipt together before retry", async () => {
    const tenantId = `tenant-queued-decision-atomic-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a",
      scope: { scopeType: "org", scopeId: tenantId }, eventType: "decision.created",
      payloadJson: { id: decisionId, title: "Release gate", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1,
      afterRecordWrite: () => { throw new Error("Simulated failure after queued decision write"); } })).toBe(0);
    expect(await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: decisionId } } })).toBeNull();
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "decisions", sourceId: decisionId } })).toBe(0);
    expect((await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).decisionProjectedAt).toBeNull();

    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { availableAt: new Date(Date.now() - 1_000) }
    });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    expect(await prisma.decision.count({ where: { tenantId, id: decisionId } })).toBe(1);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "decisions", sourceId: decisionId } })).toBe(1);
    expect((await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).decisionProjectedAt).not.toBeNull();
  });

  it("rejects delayed and competing queued decision updates at a stale revision", async () => {
    const tenantId = `tenant-queued-decision-version-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await upsertDecision({ id: decisionId, tenantId, scope, title: "Ship gate", rationale: "Initial", status: "open" });
    for (const [rationale, expectedRevision, accepted] of [
      ["Approved", 1, true], ["Stale competing change", 1, false], ["Unversioned stale change", undefined, false]
    ] as const) {
      const event = await appendEventLog({
        id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", scope,
        eventType: "decision.updated",
        payloadJson: { id: decisionId, title: "Ship gate", rationale, status: "accepted", expectedRevision },
        idempotencyKey: `idem-${randomUUID()}`
      });
      await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
      expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 }))
        .toBe(accepted ? 1 : 0);
      if (!accepted) {
        expect(await prisma.projectionJob.findUniqueOrThrow({
          where: { tenantId_eventId: { tenantId, eventId: event.id } }
        })).toMatchObject({ status: "dead", lastError: expect.stringContaining("VERSION_CONFLICT:") });
      }
    }
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ rationale: "Approved", status: "accepted", revision: 2 });
  });

  it("quarantines a legacy task event when its deterministic target already exists", async () => {
    const tenantId = `tenant-legacy-task-event-${randomUUID()}`;
    const actorId = `owner-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    const taskId = `task_${eventId}`;
    await ensureEventActor(tenantId, actorId);
    await prisma.task.create({ data: { id: taskId, tenantId, title: "Existing task",
      status: "open", scopeType: "org", scopeId: tenantId, storedBy: actorId } });
    await prisma.memoryEvent.create({ data: { id: eventId, tenantId, actorId,
      eventType: "task.created", scopeType: "org", scopeId: tenantId,
      payloadJson: { title: "Legacy task", status: "open" },
      idempotencyKey: `legacy-task-${eventId}` } });
    await expect(insertMemoryEventRaw({ id: eventId, tenantId, actorId,
      eventType: "task.created", scope: { scopeType: "org", scopeId: tenantId },
      payloadJson: { title: "Legacy task", status: "open" },
      idempotencyKey: `legacy-task-${eventId}` })).rejects.toMatchObject({ code: "PROJECTION_UNCERTAIN" });
    expect((await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: taskId } } })).title).toBe("Existing task");
  });

  it("quarantines a legacy queued decision with an existing target", async () => {
    const tenantId = `tenant-legacy-decision-event-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", scope,
      eventType: "decision.updated",
      payloadJson: { id: decisionId, title: "Old choice", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await upsertDecision({ id: decisionId, tenantId, scope, title: "Current choice", status: "accepted" });
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { decisionProjectionTracked: false }
    });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(0);
    expect(await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).toMatchObject({ status: "dead", lastError: expect.stringContaining("PROJECTION_UNCERTAIN:") });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ title: "Current choice", status: "accepted" });
  });

  it("projects an untouched legacy queued decision once", async () => {
    const tenantId = `tenant-legacy-pending-decision-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a",
      scope: { scopeType: "org", scopeId: tenantId }, eventType: "decision.created",
      payloadJson: { id: decisionId, title: "Pending choice", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { decisionProjectionTracked: false }
    });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ title: "Pending choice", revision: 1 });
    expect(await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).toMatchObject({ decisionProjectionTracked: true, decisionProjectedAt: expect.any(Date) });
  });

  it("projects memory events into the actor's stated scope", async () => {
    const tenantId = `tenant-memory-scope-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    const scope = {
      scopeType: "individual" as const, scopeId: actorId, projectId: "deployment",
      workflowId: "release", entityId: "service-api"
    };
    const factId = `fact-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    for (const [eventType, payloadJson] of [
      ["fact.created", { id: factId, key: "deployment.region", valueJson: { value: "us-east-1" } }],
      ["decision.created", { id: decisionId, title: "Deploy privately", status: "accepted" }],
      ["task.created", { id: taskId, title: "Review deployment", status: "open" }]
    ] as const) {
      await insertMemoryEvent({
        id: `evt-${randomUUID()}`, tenantId, eventType, actorId, scope, payloadJson,
        idempotencyKey: `idem-${randomUUID()}`
      });
    }
    const fact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: factId } } });
    const decision = await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } });
    const task = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: taskId } } });
    for (const row of [fact, decision, task]) {
      expect(row.scopeType).toBe("individual");
      expect(row.scopeId).toBe(actorId);
      expect(row.projectId).toBe("deployment");
    }
    const events = await queryMemoryEvents({ tenantId, limit: 50 }, actorId);
    expect(events).toHaveLength(3);
    expect(events.every((event) => JSON.stringify(event.scope) === JSON.stringify(scope))).toBe(true);
  });

  it("denies a retried memory event for another person's record the same way", async () => {
    const tenantId = `tenant-memory-denied-retry-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const adminId = `admin-${randomUUID()}`;
    const id = `decision-${randomUUID()}`;
    await insertMemoryEvent({ id: `evt-${randomUUID()}`, tenantId, eventType: "decision.recorded",
      actorId: ownerId, scope: { scopeType: "individual" as const, scopeId: ownerId },
      payloadJson: { id, title: "Freeze schema drift", status: "open" }, idempotencyKey: `idem-${randomUUID()}` });
    await ensureEventActor(tenantId, adminId);
    const event = { id: `evt-${randomUUID()}`, tenantId, eventType: "decision.recorded", actorId: adminId,
      scope: { scopeType: "individual" as const, scopeId: adminId },
      payloadJson: { id, title: "Freeze schema drift", status: "accepted" }, idempotencyKey: `idem-${randomUUID()}` };
    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
  });

  it("preserves memory event scope through a failed projection retry", async () => {
    const tenantId = `tenant-memory-scope-retry-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created", actorId,
      scope: { scopeType: "individual" as const, scopeId: actorId, projectId: "deployment" },
      payloadJson: { id, key: "deployment.region", valueJson: { value: "eu-west-1" } },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await expect(insertMemoryEvent(event, {
      afterProjection: () => { throw new Error("Simulated failure after memory event projection"); }
    })).rejects.toThrow("Simulated failure after memory event projection");
    expect(await insertMemoryEvent(event)).toEqual({ id: event.id, inserted: false });
    const fact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    expect(fact.scopeType).toBe("individual");
    expect(fact.scopeId).toBe(actorId);
    expect(fact.projectId).toBe("deployment");
  });

  it("defaults an actor's memory event to their personal scope", async () => {
    const tenantId = `tenant-memory-personal-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    await insertMemoryEvent({
      id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created", actorId,
      payloadJson: { id, key: "deployment.region", valueJson: { value: "eu-west-1" } },
      idempotencyKey: `idem-${randomUUID()}`
    });
    const fact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    expect(fact.scopeType).toBe("individual");
    expect(fact.scopeId).toBe(actorId);
  });

  it("is replay-safe for memory_events by tenant+idempotency_key", async () => {
    const tenantId = `tenant-ingest-${Date.now()}`;
    const idempotencyKey = `idem-${Date.now()}`;

    const first = await insertMemoryEvent({
      id: `evt-${Date.now()}`,
      tenantId,
      eventType: "note.created",
      actorId: "actor-1",
      payloadJson: { text: "hello" },
      idempotencyKey
    });

    const second = await insertMemoryEvent({
      id: `evt-${Date.now()}-second`,
      tenantId,
      eventType: "note.created",
      actorId: "actor-1",
      payloadJson: { text: "hello" },
      idempotencyKey
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);
  });

  it("rejects a delayed memory task event instead of reopening completed work", async () => {
    const tenantId = `tenant-memory-stale-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    const base = { id: taskId, tenantId, title: "Finish review", status: "open", expectedRevision: 0,
      scope: { scopeType: "org" as const, scopeId: tenantId } };
    await upsertTask(base, taskOperationOptions(base, "actor-1"));
    const done = { ...base, status: "done", expectedRevision: 1 };
    await upsertTask(done, taskOperationOptions(done, "actor-1"));

    const event = {
      id: `evt-${randomUUID()}`,
      tenantId,
      eventType: "task.updated",
      actorId: "actor-1",
      scope: base.scope,
      payloadJson: { id: taskId, title: "Finish review", status: "open", expectedRevision: 1 },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: taskId } } }))
      .toMatchObject({ status: "done", revision: 2 });
  });

  it("retries a stored memory task event after projection failed and applies it once", async () => {
    const tenantId = `tenant-memory-retry-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    const base = { id: taskId, tenantId, title: "Prepare release", status: "open", expectedRevision: 0,
      scope: { scopeType: "individual" as const, scopeId: "actor-1" } };
    await upsertTask(base, taskOperationOptions(base, "actor-1"));
    const event = {
      id: `evt-${randomUUID()}`,
      tenantId,
      eventType: "task.updated",
      actorId: "actor-1",
      payloadJson: { id: taskId, title: "Prepare release", status: "done", expectedRevision: 2 },
      idempotencyKey: `idem-${randomUUID()}`
    };

    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const intervening = { ...base, status: "blocked", expectedRevision: 1 };
    await upsertTask(intervening, taskOperationOptions(intervening, "actor-1"));
    const retry = await insertMemoryEvent(event);
    expect(retry).toEqual({ id: event.id, inserted: false });
    expect(await insertMemoryEvent(event)).toEqual(retry);
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: taskId } } }))
      .toMatchObject({ status: "done", revision: 3 });
  });

  it("recovers a fact or decision event stored before its first projection", async () => {
    const tenantId = `tenant-memory-unprojected-${randomUUID()}`;
    await ensureTenant(tenantId);
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const factId = `fact-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const events = [
      {
        id: `evt-${randomUUID()}`, tenantId, scope, eventType: "fact.created",
        payloadJson: { id: factId, key: "release.stage", valueJson: { value: "review" } },
        idempotencyKey: `idem-${randomUUID()}`
      },
      {
        id: `evt-${randomUUID()}`, tenantId, scope, eventType: "decision.created",
        payloadJson: { id: decisionId, title: "Require review", status: "open" },
        idempotencyKey: `idem-${randomUUID()}`
      }
    ];
    for (const event of events) {
      await prisma.memoryEvent.create({ data: {
        id: event.id, tenantId, eventType: event.eventType,
        scopeType: scope.scopeType, scopeId: scope.scopeId,
        payloadJson: event.payloadJson, idempotencyKey: event.idempotencyKey
      } });
      expect(await insertMemoryEvent(event)).toEqual({ id: event.id, inserted: false });
      expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).not.toBeNull();
    }
    expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: factId } } }))
      .toMatchObject({ key: "release.stage", valueJson: { value: "review" } });
    expect(await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ title: "Require review" });
  });

  it("quarantines an unscoped legacy event even when its target is missing", async () => {
    const tenantId = `tenant-memory-unscoped-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    await ensureTenant(tenantId);
    for (const kind of ["fact", "decision"] as const) {
      const targetId = `${kind}-${randomUUID()}`;
      const event = {
        id: `evt-${randomUUID()}`, tenantId, actorId, eventType: `${kind}.created`,
        payloadJson: kind === "fact"
          ? { id: targetId, key: "legacy.scope", valueJson: { value: "private?" } }
          : { id: targetId, title: "Legacy scope decision" },
        idempotencyKey: `idem-${randomUUID()}`
      };
      await prisma.memoryEvent.create({ data: event });
      await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "PROJECTION_UNCERTAIN" });
      expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).toBeNull();
      if (kind === "fact") {
        expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: targetId } } })).toBeNull();
      } else {
        expect(await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: targetId } } })).toBeNull();
      }
    }
  });

  it("rolls back fact and decision projections with their vectors and marker after a failure", async () => {
    const tenantId = `tenant-memory-atomic-${randomUUID()}`;
    for (const kind of ["fact", "decision"] as const) {
      const id = `${kind}-${randomUUID()}`;
      const event = {
        id: `evt-${randomUUID()}`, tenantId, eventType: `${kind}.created`,
        payloadJson: kind === "fact"
          ? { id, key: "atomic.check", valueJson: { value: "ready" } }
          : { id, title: "Atomic decision", status: "accepted" },
        idempotencyKey: `idem-${randomUUID()}`
      };
      await expect(insertMemoryEvent(event, {
        afterProjection: () => { throw new Error("Simulated failure after memory event projection"); }
      })).rejects.toThrow("Simulated failure after memory event projection");
      expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).toBeNull();
      expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } })).toBe(0);
      if (kind === "fact") {
        expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id } } })).toBeNull();
      } else {
        expect(await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id } } })).toBeNull();
      }
      expect(await insertMemoryEvent(event)).toEqual({ id: event.id, inserted: false });
      expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).not.toBeNull();
      await drainVectorOutbox({ tenantId });
      expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } })).toBe(1);
    }
  });

  it("projects a concurrent duplicate fact event once", async () => {
    const tenantId = `tenant-memory-concurrent-${randomUUID()}`;
    const factId = `fact-${randomUUID()}`;
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created",
      payloadJson: { id: factId, key: "concurrent.check", valueJson: { value: "ready" } },
      idempotencyKey: `idem-${randomUUID()}`
    };
    const results = await Promise.all([insertMemoryEvent(event), insertMemoryEvent(event)]);
    expect(results.map((result) => result.inserted).sort()).toEqual([false, true]);
    expect(await prisma.fact.count({ where: { tenantId, id: factId } })).toBe(1);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: factId } })).toBe(1);
    expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).not.toBeNull();
  });

  it("does not expire the prior fact when a superseding event projection fails", async () => {
    const tenantId = `tenant-memory-supersede-atomic-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const oldId = `fact-${randomUUID()}`;
    const newId = `fact-${randomUUID()}`;
    await upsertFact({ id: oldId, tenantId, scope, key: "provider", valueJson: { value: "old" }, conflictStrategy: "always_insert" });
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created",
      scope,
      payloadJson: {
        id: newId, key: "provider", valueJson: { value: "new" },
        linkedFactId: oldId, linkKind: "supersedes"
      },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await expect(insertMemoryEvent(event, {
      afterProjection: () => { throw new Error("Simulated failure after memory event projection"); }
    })).rejects.toThrow("Simulated failure after memory event projection");
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } })).validUntil).toBeNull();
    expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: newId } } })).toBeNull();
    await insertMemoryEvent(event);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } })).validUntil).not.toBeNull();
    expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: newId } } })).not.toBeNull();
  });

  it("serializes concurrent equal-confidence writes to one current fact", async () => {
    const tenantId = `tenant-fact-race-${randomUUID()}`;
    const key = "deployment.region";
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "deployment" };
    const writes = ["us-east-1", "eu-west-1"].map((value) => ({
      id: `fact-${randomUUID()}`, tenantId, scope, key, valueJson: { value }, confidence: 0.8
    }));
    await ensureTenant(tenantId);
    await Promise.all(writes.map((fact) => upsertFact(fact)));

    const rows = await prisma.fact.findMany({
      where: { tenantId, key }, select: { id: true, supersedesFactId: true, validUntil: true }
    });
    const current = rows.filter((row) => row.validUntil === null || row.validUntil > new Date());
    expect(rows).toHaveLength(2);
    expect(current).toHaveLength(1);
    expect(current[0]?.supersedesFactId).toBe(rows.find((row) => row.id !== current[0]?.id)?.id);
  });

  it("serializes concurrent fact memory events through the same write key", async () => {
    const tenantId = `tenant-fact-event-race-${randomUUID()}`;
    const key = "deployment.region";
    const events = ["us-east-1", "eu-west-1"].map((value) => ({
      id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created",
      payloadJson: { id: `fact-${randomUUID()}`, key, valueJson: { value }, confidence: 0.8 },
      idempotencyKey: `idem-${randomUUID()}`
    }));
    await Promise.all(events.map((event) => insertMemoryEvent(event)));

    const rows = await prisma.fact.findMany({
      where: { tenantId, key }, select: { id: true, validUntil: true }
    });
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.validUntil === null || row.validUntil > new Date())).toHaveLength(1);
    for (const event of events) {
      expect((await prisma.memoryEvent.findUniqueOrThrow({ where: { id: event.id } })).projectedAt).not.toBeNull();
    }
  });

  it("projects concurrent queued fact events into one scoped current value", async () => {
    const tenantId = `tenant-queued-fact-race-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "deployment" };
    const key = "deployment.region";
    const ids = [`fact-${randomUUID()}`, `fact-${randomUUID()}`];
    const events = await Promise.all(["us-east-1", "eu-west-1"].map((value, index) =>
      appendEventLog({
        id: `evt-${randomUUID()}`, tenantId, actorId: `writer-${index}`,
        eventType: "fact.updated", scope,
        payloadJson: { id: ids[index], key, valueJson: { value }, confidence: 0.8 },
        idempotencyKey: `idem-${randomUUID()}`
      })));
    for (const event of events) {
      await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    }
    await Promise.all(events.map((event) =>
      processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id })));

    const rows = await prisma.fact.findMany({
      where: { tenantId, key },
      select: { id: true, scopeType: true, scopeId: true, projectId: true, validUntil: true }
    });
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.validUntil === null || row.validUntil > new Date())).toHaveLength(1);
    expect(rows.every((row) => row.scopeType === scope.scopeType && row.scopeId === scope.scopeId && row.projectId === scope.projectId)).toBe(true);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts" } })).toBe(1);

    const currentId = rows.find((row) => row.validUntil === null || row.validUntil > new Date())!.id;
    const historicalId = rows.find((row) => row.id !== currentId)!.id;
    const historicalEventId = events[ids.indexOf(historicalId)]!.id;
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: historicalEventId } },
      data: { status: "failed", availableAt: new Date(Date.now() - 1_000), finishedAt: null }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: historicalEventId })).toBe(1);
    const currentAfterRetry = await prisma.fact.findMany({
      where: { tenantId, key, OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] },
      select: { id: true }
    });
    expect(currentAfterRetry.map((row) => row.id)).toEqual([currentId]);
  });

  it("applies a later queued update to the same fact ID without replaying an older event", async () => {
    const tenantId = `tenant-queued-fact-update-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "deployment" };
    const id = `fact-${randomUUID()}`;
    const key = "deployment.region";
    const first = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", eventType: "fact.created", scope,
      payloadJson: { id, key, valueJson: { value: "us-east-1" }, confidence: 0.8 },
      idempotencyKey: `idem-${randomUUID()}`
    });
    const second = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-b", eventType: "fact.updated", scope,
      payloadJson: { id, key, valueJson: { value: "eu-west-1" }, confidence: 0.8, expectedRevision: 1 },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: first.id }, { processImmediately: false });
    await enqueueConsolidation({ tenantId, eventId: second.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: first.id })).toBe(1);
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: second.id })).toBe(1);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toEqual({ value: "eu-west-1" });

    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: first.id } },
      data: { status: "failed", availableAt: new Date(Date.now() - 1_000), finishedAt: null }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: first.id })).toBe(1);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toEqual({ value: "eu-west-1" });
  });

  it("rolls back a queued fact and receipt together, then retries once", async () => {
    const tenantId = `tenant-queued-fact-retry-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", eventType: "fact.created",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "deployment" },
      payloadJson: { id, key: "deployment.region", valueJson: { value: "us-east-1" } },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id,
      afterRecordWrite: () => { throw new Error("Simulated failure after queued fact write"); } })).toBe(0);
    expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id } } })).toBeNull();
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
    expect((await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).factProjectedAt).toBeNull();

    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { availableAt: new Date(Date.now() - 1_000) }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id })).toBe(1);
    expect(await prisma.fact.count({ where: { tenantId, id } })).toBe(1);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
    expect((await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).factProjectedAt).not.toBeNull();
  });

  it("quarantines a legacy queued fact event without a projection receipt", async () => {
    const tenantId = `tenant-legacy-fact-event-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", eventType: "fact.updated",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "deployment" },
      payloadJson: { id, key: "deployment.region", valueJson: { value: "obsolete" } },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await upsertFact({ id, tenantId, key: "deployment.region", valueJson: { value: "current" },
      scope: { scopeType: "org", scopeId: tenantId, projectId: "deployment" } });
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { factProjectionTracked: false }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id })).toBe(0);
    expect((await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    })).status).toBe("dead");
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toEqual({ value: "current" });
  });

  it("projects an untouched legacy queued fact event once", async () => {
    const tenantId = `tenant-legacy-pending-fact-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    const event = await appendEventLog({
      id: `evt-${randomUUID()}`, tenantId, actorId: "writer-a", eventType: "fact.created",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "deployment" },
      payloadJson: { id, key: "deployment.region", valueJson: { value: "current" } },
      idempotencyKey: `idem-${randomUUID()}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await prisma.projectionJob.update({
      where: { tenantId_eventId: { tenantId, eventId: event.id } },
      data: { factProjectionTracked: false }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id })).toBe(1);
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).valueJson)
      .toEqual({ value: "current" });
    const job = await prisma.projectionJob.findUniqueOrThrow({
      where: { tenantId_eventId: { tenantId, eventId: event.id } }
    });
    expect(job.factProjectionTracked).toBe(true);
    expect(job.factProjectedAt).not.toBeNull();
  });

  it("does not revive an obsolete fact when its original write is retried", async () => {
    const tenantId = `tenant-stale-fact-retry-${randomUUID()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "deployment" };
    const oldFact = {
      id: `fact-${randomUUID()}`, tenantId, scope, key: "deployment.region",
      valueJson: { value: "us-east-1" }, confidence: 0.8
    };
    const replacement = {
      ...oldFact, id: `fact-${randomUUID()}`, valueJson: { value: "eu-west-1" }
    };
    await upsertFact(oldFact);
    await upsertFact(replacement);
    await expect(upsertFact(oldFact)).rejects.toMatchObject({ code: "STALE_FACT_WRITE" });
    await expect(upsertFact({ ...oldFact, valueJson: { value: "ap-south-1" } }))
      .rejects.toMatchObject({ code: "STALE_FACT_WRITE" });

    const current = await prisma.fact.findMany({
      where: {
        tenantId, key: oldFact.key,
        OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }]
      }, select: { id: true, valueJson: true }
    });
    expect(current).toEqual([{ id: replacement.id, valueJson: replacement.valueJson }]);
  });

  it("does not recreate a deleted decision after its completed event is retried", async () => {
    const tenantId = `tenant-memory-deleted-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "decision.created",
      payloadJson: { id: decisionId, title: "Retired choice", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await insertMemoryEvent(event);
    await prisma.decision.delete({ where: { tenantId_id: { tenantId, id: decisionId } } });
    expect(await insertMemoryEvent(event)).toEqual({ id: event.id, inserted: false });
    expect(await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: decisionId } } })).toBeNull();
  });

  it("reports an unmarked partial decision projection instead of overwriting it", async () => {
    const tenantId = `tenant-memory-partial-${randomUUID()}`;
    await ensureTenant(tenantId);
    const decisionId = `decision-${randomUUID()}`;
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "decision.updated",
      payloadJson: { id: decisionId, title: "Old choice", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await prisma.memoryEvent.create({ data: event });
    await prisma.decision.create({ data: { id: decisionId, tenantId, title: "Newer choice", status: "accepted" } });
    await expect(insertMemoryEvent(event)).rejects.toMatchObject({ code: "PROJECTION_UNCERTAIN" });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
      .toMatchObject({ title: "Newer choice", status: "accepted" });
  });

  it("writes facts/decisions/tasks", async () => {
    const tenantId = `tenant-write-${Date.now()}`;

    await upsertFact({
      id: `fact-${Date.now()}`,
      tenantId,
      key: "customer.stage",
      valueJson: { value: "onboarding" }
    });

    await upsertDecision({
      id: `decision-${Date.now()}`,
      tenantId,
      title: "Adopt One Brain",
      status: "open"
    });

    await upsertTask({
      id: `task-${Date.now()}`,
      tenantId,
      title: "Ship ingestion API",
      status: "open"
    });

    const factCount = await prisma.fact.count({ where: { tenantId } });
    const decisionCount = await prisma.decision.count({ where: { tenantId } });
    const taskCount = await prisma.task.count({ where: { tenantId } });

    expect(factCount).toBeGreaterThanOrEqual(1);
    expect(decisionCount).toBeGreaterThanOrEqual(1);
    expect(taskCount).toBeGreaterThanOrEqual(1);
  });

  it("appends replay-safe event_log rows and event links", async () => {
    const tenantId = `tenant-v2-${Date.now()}`;
    const idempotencyKey = `evt-idem-${Date.now()}`;

    const first = await appendEventLog({
      id: `evt-v2-${Date.now()}`,
      tenantId,
      actorId: "actor-1",
      eventType: "tool.call",
      scope: { scopeType: "org", scopeId: "team-1", projectId: "proj-1" },
      payloadJson: { ok: true },
      idempotencyKey
    });

    const second = await appendEventLog({
      id: `evt-v2-${Date.now()}-retry`,
      tenantId,
      actorId: "actor-1",
      eventType: "tool.call",
      scope: { scopeType: "org", scopeId: "team-1", projectId: "proj-1" },
      payloadJson: { ok: true },
      idempotencyKey
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);

    const link = await appendEventLink({
      tenantId,
      eventId: first.id,
      linkType: "citation",
      targetRef: "fact://abc"
    });
    expect(link.id).toBeTruthy();

    const linkCount = await prisma.eventLink.count({ where: { tenantId, eventId: first.id } });
    expect(linkCount).toBeGreaterThanOrEqual(1);
  });

  it("queues consolidation jobs and projects working/evidence state", async () => {
    const tenantId = `tenant-proj-${Date.now()}`;

    const event = await appendEventLog({
      id: `evt-proj-${Date.now()}`,
      tenantId,
      actorId: "actor-1",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "proj-9" },
      payloadJson: {
        id: `task-${Date.now()}`,
        title: "Ship phase 2",
        status: "open",
        assigneeId: "actor-1"
      },
      idempotencyKey: `idem-proj-${Date.now()}`
    });

    await appendEventLink({
      tenantId,
      eventId: event.id,
      linkType: "citation",
      targetRef: "decision://phase2"
    });

    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await processConsolidationQueue({ maxJobs: 5, tenantId });

    const jobCount = await prisma.projectionJob.count({ where: { tenantId, eventId: event.id, status: "done" } });
    expect(jobCount).toBe(1);

    const state = await prisma.workingState.findFirst({
      where: { tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event" },
      select: { stateValue: true }
    });
    expect(state).not.toBeNull();

    const evidence = await prisma.evidenceState.findFirst({
      where: { tenantId, eventId: event.id },
      select: { linksJson: true }
    });
    expect(evidence).not.toBeNull();
  });

  it("reports queue stats and freshness lag for projected events", async () => {
    const tenantId = `tenant-stats-${Date.now()}`;

    const event = await appendEventLog({
      id: `evt-stats-${Date.now()}`,
      tenantId,
      actorId: "actor-stats",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "proj-stats" },
      payloadJson: {
        id: `task-stats-${Date.now()}`,
        title: "Measure queue freshness",
        status: "open"
      },
      idempotencyKey: `idem-stats-${Date.now()}`
    });

    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });

    const before = await getProjectionQueueStats(tenantId);
    expect(before.pending + before.failed).toBeGreaterThanOrEqual(1);

    await processConsolidationQueue({ maxJobs: 5, tenantId });

    const after = await getProjectionQueueStats(tenantId);
    expect(after.done).toBeGreaterThanOrEqual(1);

    const lagMs = await getProjectionFreshnessLagMs(tenantId, event.id);
    expect(lagMs).not.toBeNull();
    expect((lagMs ?? -1)).toBeGreaterThanOrEqual(0);
  });

  it("applies retry/backoff on projection failure and succeeds after retry", async () => {
    const tenantId = `tenant-retry-${Date.now()}`;

    const event = await appendEventLog({
      id: `evt-retry-${Date.now()}`,
      tenantId,
      actorId: "actor-retry",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId, projectId: "proj-retry" },
      payloadJson: {
        id: `task-retry-${Date.now()}`,
        title: "This should fail once",
        status: "open",
        dueAt: "not-a-date"
      },
      idempotencyKey: `idem-retry-${Date.now()}`
    });

    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await processConsolidationQueue({ maxJobs: 1, tenantId });

    let failed = await prisma.projectionJob.findFirst({
      where: { tenantId, eventId: event.id },
      select: { status: true, attemptCount: true, lastError: true }
    });

    // Stabilize against occasional queue timing jitter in CI/local runs.
    if (failed?.status === "pending") {
      await processConsolidationQueue({ maxJobs: 1, tenantId });
      failed = await prisma.projectionJob.findFirst({
        where: { tenantId, eventId: event.id },
        select: { status: true, attemptCount: true, lastError: true }
      });
    }
    expect(failed?.status).toBe("failed");
    expect((failed?.attemptCount ?? 0)).toBeGreaterThanOrEqual(1);
    expect(String(failed?.lastError ?? "").length).toBeGreaterThan(0);

    await prisma.projectionJob.updateMany({
      where: { tenantId, eventId: event.id },
      data: { availableAt: new Date(Date.now() + 60_000) }
    });
    expect(await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id })).toBe(0);

    // Remove the bad 'dueAt' key from payload — requires Postgres JSON minus operator, must stay raw
    await prisma.$executeRaw`
      UPDATE event_log SET payload_json = payload_json - 'dueAt'
      WHERE tenant_id = ${tenantId} AND id = ${event.id}
    `;

    // Force the retry due using the database clock; a client Date can be a few
    // milliseconds ahead of PostgreSQL now() and leave the job unclaimed.
    await prisma.$executeRaw`
      UPDATE projection_jobs SET available_at = now() - interval '1 second'
      WHERE tenant_id = ${tenantId} AND event_id = ${event.id}
    `;

    await processConsolidationQueue({ maxJobs: 1, tenantId });

    const done = await prisma.projectionJob.findFirst({
      where: { tenantId, eventId: event.id },
      select: { status: true, attemptCount: true }
    });
    expect(done?.status).toBe("done");
    expect((done?.attemptCount ?? 0)).toBeGreaterThanOrEqual(2);
  });

  it("rejects a delayed unversioned task event after the task was completed", async () => {
    const suffix = randomUUID();
    const tenantId = `tenant-late-${suffix}`;
    const taskId = `task-late-${suffix}`;
    const base = { id: taskId, tenantId, title: "Finish billing migration", status: "open",
      scope: { scopeType: "org" as const, scopeId: tenantId } };
    await upsertTask(base, taskOperationOptions(base, "actor-1"));
    const event = await appendEventLog({
      id: `evt-late-${suffix}`, tenantId, actorId: "actor-1", eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId },
      payloadJson: { id: taskId, title: base.title, status: "open" },
      idempotencyKey: `late-${suffix}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });

    const doneWrite = { ...base, status: "done", expectedRevision: 1 };
    await upsertTask(doneWrite, taskOperationOptions(doneWrite, "actor-1"));
    const versionBefore = await prisma.workingState.findFirstOrThrow({ where: {
      tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event"
    } });
    await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id });

    expect(await prisma.task.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: taskId } }
    })).toMatchObject({ status: "done", revision: 2 });
    expect(await prisma.projectionJob.findFirstOrThrow({ where: { tenantId, eventId: event.id } }))
      .toMatchObject({ status: "dead", attemptCount: 1,
        lastError: expect.stringContaining("VERSION_CONFLICT:") });
    expect((await getProjectionQueueStats(tenantId)).dead).toBe(1);
    expect(await prisma.workingState.findFirst({
      where: { tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event" }
    })).toMatchObject({ version: versionBefore.version, sourceEventId: versionBefore.sourceEventId });
  });

  it("applies a versioned task event once even if its projection is retried", async () => {
    const suffix = randomUUID();
    const tenantId = `tenant-event-retry-${suffix}`;
    const taskId = `task-event-retry-${suffix}`;
    const base = { id: taskId, tenantId, title: "Review deployment", status: "open",
      scope: { scopeType: "org" as const, scopeId: tenantId } };
    await upsertTask(base, taskOperationOptions(base, "actor-1"));
    const event = await appendEventLog({
      id: `evt-event-retry-${suffix}`, tenantId, actorId: "actor-1", eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId },
      payloadJson: { id: taskId, title: base.title, status: "blocked", expectedRevision: 1 },
      idempotencyKey: `event-retry-${suffix}`
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id });
    expect(await prisma.task.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: taskId } }
    })).toMatchObject({ status: "blocked", revision: 2 });

    await prisma.$executeRaw`
      UPDATE projection_jobs SET status = 'failed', available_at = now() - interval '1 second'
      WHERE tenant_id = ${tenantId} AND event_id = ${event.id}
    `;
    await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id });
    expect(await prisma.task.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: taskId } }
    })).toMatchObject({ status: "blocked", revision: 2 });
    expect(await prisma.projectionJob.findFirstOrThrow({ where: { tenantId, eventId: event.id } }))
      .toMatchObject({ status: "done", attemptCount: 2 });
  });

  it("projects reused task IDs into separate tenants without mixing commitments", async () => {
    const suffix = randomUUID();
    const taskId = `shared-task-${suffix}`;
    const firstTenant = `tenant-first-${suffix}`;
    const secondTenant = `tenant-second-${suffix}`;
    for (const [tenantId, title] of [
      [firstTenant, "First tenant work"], [secondTenant, "Second tenant work"]
    ]) {
      const event = await appendEventLog({
        id: `evt-${tenantId}`, tenantId, actorId: "actor-1", eventType: "task.created",
        scope: { scopeType: "org", scopeId: tenantId },
        payloadJson: { id: taskId, title, status: "open" },
        idempotencyKey: `task-create-${tenantId}`
      });
      await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
      await processConsolidationQueue({ maxJobs: 1, tenantId, eventId: event.id });
      expect(await prisma.projectionJob.findFirstOrThrow({ where: { tenantId, eventId: event.id } }))
        .toMatchObject({ status: "done" });
    }
    const commitments = await prisma.commitment.findMany({
      where: { id: taskId }, orderBy: { tenantId: "asc" }
    });
    expect(commitments).toHaveLength(2);
    expect(commitments.map((row) => row.title).sort())
      .toEqual(["First tenant work", "Second tenant work"]);
  });

  it("prevents duplicate processing across concurrent workers", async () => {
    const tenantId = `tenant-concurrency-${Date.now()}`;

    const eventOne = await appendEventLog({
      id: `evt-concurrency-1-${Date.now()}`,
      tenantId,
      actorId: "actor-concurrency",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId },
      payloadJson: { id: `task-concurrency-1-${Date.now()}`, title: "job-1", status: "open" },
      idempotencyKey: `idem-concurrency-1-${Date.now()}`
    });

    const eventTwo = await appendEventLog({
      id: `evt-concurrency-2-${Date.now()}`,
      tenantId,
      actorId: "actor-concurrency",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: tenantId },
      payloadJson: { id: `task-concurrency-2-${Date.now()}`, title: "job-2", status: "open" },
      idempotencyKey: `idem-concurrency-2-${Date.now()}`
    });

    await enqueueConsolidation({ tenantId, eventId: eventOne.id }, { processImmediately: false });
    await enqueueConsolidation({ tenantId, eventId: eventTwo.id }, { processImmediately: false });

    // Pending means ready immediately; Prisma's timestamp can be a few
    // milliseconds ahead of PostgreSQL's claim clock under parallel load.
    await prisma.projectionJob.updateMany({
      where: { tenantId, status: "pending" },
      data: { availableAt: new Date(Date.now() + 60_000) }
    });

    await Promise.all([
      processConsolidationQueue({ maxJobs: 1, tenantId }),
      processConsolidationQueue({ maxJobs: 1, tenantId })
    ]);

    const rows = await prisma.projectionJob.findMany({
      where: { tenantId },
      orderBy: { createdAt: "asc" },
      select: { status: true, attemptCount: true }
    });

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe("done");
      expect(row.attemptCount).toBe(1);
    }
  });

  it("returns empty conventions when none exist", async () => {
    const tenantId = `tenant-conv-${Date.now()}`;
    const rows = await listConventions({
      tenantId,
      scope: {
        scopeType: "org",
        scopeId: "team-empty"
      },
      category: "naming"
    });

    expect(rows).toEqual([]);
  });
});
