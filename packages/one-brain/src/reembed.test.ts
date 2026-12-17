import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { writeTaskForPrincipal } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { drainUntilSettled, waitForVectorJobsToSettle } from "./vector-jobs.js";

const LEASE_MS = 60_000;
const HOLD_MS = 800;
const POLL_MS = 50;
const SHORT_LIMIT_MS = 300;
const created: { tenantId: string; userId: string }[] = [];

async function workspaceWithOneJob(): Promise<string> {
  const suffix = randomUUID();
  const ids = { tenantId: `reembed-${suffix}`, userId: `reembed-user-${suffix}` };
  created.push(ids);
  await prisma.tenant.create({ data: { id: ids.tenantId, name: ids.tenantId } });
  await prisma.user.create({ data: { id: ids.userId, email: `${suffix}@example.test` } });
  await prisma.userTenantMembership.create({ data: { ...ids, role: "owner" } });
  await writeTaskForPrincipal(
    { id: `task-${suffix}`, tenantId: ids.tenantId, title: "Re-embed me", status: "open", scope: { scopeType: "org", scopeId: ids.tenantId } },
    { kind: "user", userId: ids.userId },
  );
  return ids.tenantId;
}

afterEach(async () => {
  for (const { tenantId, userId } of created.splice(0)) {
    await prisma.continuityOutbox.deleteMany({ where: { tenantId } });
    await prisma.vectorRecord.deleteMany({ where: { tenantId } });
    await prisma.task.deleteMany({ where: { tenantId } });
    await prisma.commitment.deleteMany({ where: { tenantId } });
    await prisma.eventLog.deleteMany({ where: { tenantId } });
    await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
    await prisma.workingState.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.user.delete({ where: { id: userId } });
  }
});

describe("drainUntilSettled", () => {
  it("does not return while another worker still holds a vector job", async () => {
    const tenantId = await workspaceWithOneJob();
    await prisma.continuityOutbox.updateMany({
      where: { tenantId, queueName: "vector-index" },
      data: { status: "dispatching", attempts: 1, availableAt: new Date(Date.now() + LEASE_MS) },
    });
    let finished = false;
    const waiting = drainUntilSettled(tenantId).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    expect(finished).toBe(false);
    await prisma.continuityOutbox.updateMany({ where: { tenantId, queueName: "vector-index" }, data: { status: "sent" } });
    await waiting;
    expect(finished).toBe(true);
  });

  it("drains pending jobs and returns once none are open", async () => {
    const tenantId = await workspaceWithOneJob();
    await drainUntilSettled(tenantId);
    expect(await prisma.vectorRecord.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index", status: { in: ["pending", "dispatching"] } } })).toBe(0);
  });

  it("fails instead of returning while a vector job is dead", async () => {
    const tenantId = await workspaceWithOneJob();
    await prisma.continuityOutbox.updateMany({ where: { tenantId, queueName: "vector-index" }, data: { status: "dead", attempts: 5 } });
    await expect(drainUntilSettled(tenantId)).rejects.toThrow("could not be re-embedded");
  });
});

describe("waitForVectorJobsToSettle", () => {
  const openJobs = (tenantId: string) =>
    prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index", status: { in: ["pending", "dispatching"] } } });

  it("gives up at the limit and leaves open jobs where they are", async () => {
    const tenantId = await workspaceWithOneJob();
    expect(await waitForVectorJobsToSettle(tenantId, SHORT_LIMIT_MS, POLL_MS)).toBe("timeout");
    expect(await openJobs(tenantId)).toBe(1);
    expect(await prisma.vectorRecord.count({ where: { tenantId } })).toBe(0);
  });

  it("reports done once the jobs are finished by someone else", async () => {
    const tenantId = await workspaceWithOneJob();
    const waiting = waitForVectorJobsToSettle(tenantId, LEASE_MS, POLL_MS);
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    await prisma.continuityOutbox.updateMany({ where: { tenantId, queueName: "vector-index" }, data: { status: "sent" } });
    expect(await waiting).toBe("done");
  });

  it("reports dead when a job is dead", async () => {
    const tenantId = await workspaceWithOneJob();
    await prisma.continuityOutbox.updateMany({ where: { tenantId, queueName: "vector-index" }, data: { status: "dead", attempts: 5 } });
    expect(await waitForVectorJobsToSettle(tenantId, LEASE_MS, POLL_MS)).toBe("dead");
  });
});
