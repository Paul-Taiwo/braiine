import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { prisma } from "@one-brain/ingest-service";
import { drainVectorOutbox } from "@one-brain/continuity-writes";
import { describe, expect, it } from "vitest";
import { call, openSession, rows } from "./head_to_head_one_brain.js";

function fixture() {
  const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
    "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
  const tenantId = `tenant-retry-${suffix}`;
  const actorId = `actor-${suffix}`;
  const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
  const taskId = `task-${suffix}`;
  const write = { tenantId, scope, id: taskId, title: "Continue billing migration", status: "open",
    assigneeId: actorId, operationId: `create-${taskId}` };
  return { tenantId, actorId, scope, taskId, write };
}

async function expectSingleCurrentTask(input: ReturnType<typeof fixture>) {
  const task = await prisma.task.findMany({ where: { tenantId: input.tenantId, id: input.taskId } });
  expect(task).toHaveLength(1);
  expect(task[0]?.status).toBe("open");
  const activity = await prisma.eventLog.findMany({
    where: { tenantId: input.tenantId, eventType: "knowledge.task_created" }
  });
  expect(activity).toHaveLength(1);
  await drainVectorOutbox({ tenantId: input.tenantId });
  const vectors = await prisma.vectorRecord.findMany({
    where: { tenantId: input.tenantId, sourceTable: "tasks", sourceId: input.taskId }
  });
  expect(vectors).toHaveLength(1);

  const receiver = await openSession(input.tenantId, input.actorId);
  try {
    const handoff = await call(receiver, "brain_handoff_state", {
      tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
      scope: input.scope, profile: "handoff"
    });
    expect(rows(handoff.openCommitments).filter((item) => item.id === input.taskId)).toHaveLength(1);
  } finally {
    await receiver.client.close();
  }
}

describe.skipIf(!process.env.DATABASE_URL)("native MCP task write retries", () => {
  it("recovers after a lost acknowledgment and retry in a new process", async () => {
    const input = fixture();
    const first = await openSession(input.tenantId, input.actorId);
    try {
      // The server commits the write, but the caller discards the reply.
      await call(first, "brain_record_task", input.write);
    } finally {
      await first.client.close();
    }

    const retry = await openSession(input.tenantId, input.actorId);
    try {
      expect(await call(retry, "brain_record_task", input.write)).toMatchObject({
        ok: true, id: input.taskId, alreadyApplied: true
      });
    } finally {
      await retry.client.close();
    }
    await expectSingleCurrentTask(input);
  }, 45_000);

  it("coalesces concurrent identical writes from independent processes", async () => {
    const input = fixture();
    const [first, second] = await Promise.all([
      openSession(input.tenantId, input.actorId), openSession(input.tenantId, input.actorId)
    ]);
    try {
      const responses = await Promise.all([
        call(first, "brain_record_task", input.write),
        call(second, "brain_record_task", input.write)
      ]);
      expect(responses).toEqual([
        expect.objectContaining({ ok: true, id: input.taskId }),
        expect.objectContaining({ ok: true, id: input.taskId })
      ]);
    } finally {
      await Promise.all([first.client.close(), second.client.close()]);
    }
    await expectSingleCurrentTask(input);
  }, 45_000);

  it("does not let an old open-write retry undo a later completion", async () => {
    const input = fixture();
    const source = await openSession(input.tenantId, input.actorId);
    try {
      await call(source, "brain_record_task", input.write);
      await call(source, "brain_record_task", { ...input.write, status: "done", expectedRevision: 1,
        operationId: `finish-${input.taskId}` });
    } finally {
      await source.client.close();
    }
    const retry = await openSession(input.tenantId, input.actorId);
    try {
      expect(await call(retry, "brain_record_task", input.write)).toMatchObject({ alreadyApplied: true });
      const handoff = await call(retry, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(handoff.openCommitments).some((item) => item.id === input.taskId)).toBe(false);

      // A new operation can intentionally reopen the task.
      await call(retry, "brain_record_task", {
        ...input.write, expectedRevision: 2, operationId: `reopen-${input.taskId}`
      });
      const reopened = await call(retry, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(reopened.openCommitments).some((item) => item.id === input.taskId)).toBe(true);
    } finally {
      await retry.client.close();
    }
  }, 45_000);

  it("rejects a replay when the actor no longer has org write permission", async () => {
    const input = fixture();
    const owner = await openSession(input.tenantId, input.actorId);
    try {
      await call(owner, "brain_record_task", input.write);
    } finally {
      await owner.client.close();
    }

    await prisma.userTenantMembership.update({
      where: { userId_tenantId: { userId: input.actorId, tenantId: input.tenantId } },
      data: { role: "member" }
    });
    const member = await openSession(input.tenantId, input.actorId, ["member"]);
    try {
      await expect(call(member, "brain_record_task", input.write)).rejects.toThrow(/Members cannot write to org knowledge/);
    } finally {
      await member.client.close();
    }
  }, 45_000);

  it("rejects reuse of an operationId for different task content", async () => {
    const input = fixture();
    const session = await openSession(input.tenantId, input.actorId);
    try {
      const first = { ...input.write, operationId: `operation-${input.taskId}` };
      await call(session, "brain_record_task", first);
      await expect(call(session, "brain_record_task", { ...first, status: "done" }))
        .rejects.toThrow(/operationId was reused with different content/);
      expect(await prisma.task.findUnique({
        where: { tenantId_id: { tenantId: input.tenantId, id: input.taskId } }
      })).toMatchObject({ status: "open" });
      expect(await prisma.continuityOperation.count({ where: { tenantId: input.tenantId, targetType: "task" } })).toBe(1);
    } finally {
      await session.client.close();
    }
  }, 45_000);

  it("rejects one of two concurrent updates based on the same task revision", async () => {
    const input = fixture();
    const otherActor = `other-${input.taskId}`;
    const source = await openSession(input.tenantId, input.actorId);
    let expectedRevision: number;
    try {
      const created = await call(source, "brain_record_task", input.write);
      expectedRevision = Number(created.revision);
      const handoff = await call(source, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(handoff.openCommitments).find((task) => task.id === input.taskId)?.revision).toBe(expectedRevision);
    } finally {
      await source.client.close();
    }

    const [first, second] = await Promise.all([
      openSession(input.tenantId, input.actorId),
      openSession(input.tenantId, otherActor)
    ]);
    try {
      const results = await Promise.allSettled([
        call(first, "brain_record_task", {
          ...input.write, status: "blocked", expectedRevision, operationId: `block-${input.taskId}`
        }),
        call(second, "brain_record_task", {
          ...input.write, status: "done", expectedRevision, operationId: `finish-${input.taskId}`
        })
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.status === "rejected" ? rejected.reason.message : "")
        .toMatch(/VERSION_CONFLICT: Task changed/);
      const task = await prisma.task.findUniqueOrThrow({
        where: { tenantId_id: { tenantId: input.tenantId, id: input.taskId } }
      });
      expect(task.revision).toBe(expectedRevision + 1);
      expect(["blocked", "done"]).toContain(task.status);
      expect(await prisma.continuityOperation.count({ where: { tenantId: input.tenantId, targetType: "task" } })).toBe(2);
    } finally {
      await Promise.all([first.client.close(), second.client.close()]);
    }
  }, 45_000);

  it("reports a lock timeout as retryable and applies the same operation in a fresh process", async () => {
    const input = fixture();
    const source = await openSession(input.tenantId, input.actorId);
    const update = {
      ...input.write, status: "blocked", expectedRevision: 1,
      operationId: `timeout-retry-${input.taskId}`
    };
    try {
      expect(await call(source, "brain_record_task", input.write)).toMatchObject({ revision: 1 });
      let signalLocked!: () => void;
      let release!: () => void;
      const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const blocker = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE tenant_id = ${input.tenantId} AND id = ${input.taskId} FOR UPDATE`;
        signalLocked();
        await hold;
      }, { timeout: 30_000 });
      await locked;
      const attempt = call(source, "brain_record_task", update).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      try {
        let waiting = false;
        const waitUntil = Date.now() + 10_000;
        while (Date.now() < waitUntil) {
          const waiters = await prisma.$queryRawUnsafe<Array<{ pid: number }>>(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT id FROM tasks WHERE tenant_id = %'",
          );
          if (waiters.length > 0) { waiting = true; break; }
          await sleep(50);
        }
        expect(waiting).toBe(true);
        await sleep(5_500);
      } finally {
        release();
        await blocker;
      }
      const outcome = await attempt;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect((outcome.error as Error).message).toMatch(/write timed out.*same operationId/);
      expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId: input.tenantId, id: input.taskId } } }))
        .toMatchObject({ status: "open", revision: 1 });
      expect(await prisma.continuityOperation.count({ where: { tenantId: input.tenantId, targetType: "task" } })).toBe(1);
      await drainVectorOutbox({ tenantId: input.tenantId });
      expect(await prisma.vectorRecord.findFirst({ where: { tenantId: input.tenantId, sourceTable: "tasks", sourceId: input.taskId } }))
        .toMatchObject({ chunkText: "Continue billing migration open" });
    } finally {
      await source.client.close();
    }

    const retry = await openSession(input.tenantId, input.actorId);
    try {
      expect(await call(retry, "brain_record_task", update)).toMatchObject({ revision: 2 });
      expect(await prisma.continuityOperation.count({ where: { tenantId: input.tenantId, targetType: "task" } })).toBe(2);
      await drainVectorOutbox({ tenantId: input.tenantId });
      expect(await prisma.vectorRecord.findFirst({ where: { tenantId: input.tenantId, sourceTable: "tasks", sourceId: input.taskId } }))
        .toMatchObject({ chunkText: "Continue billing migration blocked" });
    } finally {
      await retry.client.close();
    }
  }, 45_000);

  it("rejects an unversioned update instead of overwriting a newer task state", async () => {
    const input = fixture();
    const source = await openSession(input.tenantId, input.actorId);
    try {
      expect(await call(source, "brain_record_task", input.write)).toMatchObject({ revision: 1 });
      expect(await call(source, "brain_record_task", {
        ...input.write, status: "done", expectedRevision: 1,
        operationId: `finish-${input.taskId}`
      })).toMatchObject({ revision: 2 });
    } finally {
      await source.client.close();
    }

    const stale = await openSession(input.tenantId, input.actorId);
    try {
      await expect(call(stale, "brain_record_task", {
        ...input.write, operationId: `stale-open-${input.taskId}`
      })).rejects.toThrow(/VERSION_CONFLICT: expectedRevision is required/);
      expect(await prisma.task.findUniqueOrThrow({
        where: { tenantId_id: { tenantId: input.tenantId, id: input.taskId } }
      })).toMatchObject({ status: "done", revision: 2 });
    } finally {
      await stale.client.close();
    }
  }, 45_000);
});
