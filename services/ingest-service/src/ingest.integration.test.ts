import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  appendEventLink,
  appendEventLog,
  insertMemoryEvent,
  listConventions,
  prisma,
  upsertDecision,
  upsertFact,
  upsertTask
} from "./db.js";
import { enqueueConsolidation, getProjectionFreshnessLagMs, getProjectionQueueStats, processConsolidationQueue } from "./consolidator.js";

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
      payloadJson: { text: "hello again" },
      idempotencyKey
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);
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
      scope: { scopeType: "org", scopeId: "team-proj", projectId: "proj-9" },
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
      where: { tenantId, scopeType: "org", scopeId: "team-proj", stateKey: "last_event" },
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
      scope: { scopeType: "org", scopeId: "team-stats", projectId: "proj-stats" },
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
      scope: { scopeType: "org", scopeId: "team-retry", projectId: "proj-retry" },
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

    // Remove the bad 'dueAt' key from payload — requires Postgres JSON minus operator, must stay raw
    await prisma.$executeRaw`
      UPDATE event_log SET payload_json = payload_json - 'dueAt'
      WHERE tenant_id = ${tenantId} AND id = ${event.id}
    `;

    await prisma.projectionJob.updateMany({
      where: { tenantId, eventId: event.id },
      data: { availableAt: new Date() }
    });

    await processConsolidationQueue({ maxJobs: 1, tenantId });

    const done = await prisma.projectionJob.findFirst({
      where: { tenantId, eventId: event.id },
      select: { status: true, attemptCount: true }
    });
    expect(done?.status).toBe("done");
    expect((done?.attemptCount ?? 0)).toBeGreaterThanOrEqual(2);
  });

  it("prevents duplicate processing across concurrent workers", async () => {
    const tenantId = `tenant-concurrency-${Date.now()}`;

    const eventOne = await appendEventLog({
      id: `evt-concurrency-1-${Date.now()}`,
      tenantId,
      actorId: "actor-concurrency",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: "team-concurrency" },
      payloadJson: { id: `task-concurrency-1-${Date.now()}`, title: "job-1", status: "open" },
      idempotencyKey: `idem-concurrency-1-${Date.now()}`
    });

    const eventTwo = await appendEventLog({
      id: `evt-concurrency-2-${Date.now()}`,
      tenantId,
      actorId: "actor-concurrency",
      eventType: "task.updated",
      scope: { scopeType: "org", scopeId: "team-concurrency" },
      payloadJson: { id: `task-concurrency-2-${Date.now()}`, title: "job-2", status: "open" },
      idempotencyKey: `idem-concurrency-2-${Date.now()}`
    });

    await enqueueConsolidation({ tenantId, eventId: eventOne.id }, { processImmediately: false });
    await enqueueConsolidation({ tenantId, eventId: eventTwo.id }, { processImmediately: false });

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
