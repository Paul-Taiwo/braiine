import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";
import { taskOperationOptions, upsertTask } from "@one-brain/continuity-writes/test-fixtures";

const suffix = randomUUID().replaceAll("-", "");
const tenantId = `tenant-state-revisions-${suffix}`;
const otherTenantId = `tenant-other-revisions-${suffix}`;
const taskId = `task-${suffix}`;
const factId = `fact-${suffix}`;

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }
  });
  await prisma.tenant.createMany({ data: [
    { id: tenantId, name: "State revision test" },
    { id: otherTenantId, name: "Other revision test" }
  ] });
}, 30_000);

afterAll(async () => {
  await prisma.taskOperation.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } });
  await prisma.vectorRecord.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } });
  await prisma.task.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } });
  await prisma.fact.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } });
});

describe("task and fact revision ledgers", () => {
  it("captures source changes atomically without replaying no-ops or crossing tenants", async () => {
    await prisma.task.create({ data: {
      tenantId, id: taskId, title: "Check webhook delivery", status: "open",
      scopeType: "org", scopeId: tenantId, projectId: "billing"
    } });
    await prisma.fact.create({ data: {
      tenantId, id: factId, key: "provider.current",
      valueJson: { value: "Provider A" }, scopeType: "org", scopeId: tenantId,
      projectId: "billing", storedBy: "actor-a"
    } });
    await prisma.task.create({ data: {
      tenantId: otherTenantId, id: taskId, title: "Other tenant task", status: "open",
      scopeType: "org", scopeId: otherTenantId, projectId: "billing"
    } });
    await prisma.fact.create({ data: {
      tenantId: otherTenantId, id: factId, key: "provider.current",
      valueJson: { value: "Private provider" }, scopeType: "org", scopeId: otherTenantId,
      projectId: "billing"
    } });

    await prisma.task.update({
      where: { tenantId_id: { tenantId, id: taskId } },
      data: { status: "blocked", revision: { increment: 1 } }
    });
    await prisma.fact.update({
      where: { tenantId_id: { tenantId, id: factId } },
      data: { valueJson: { value: "Provider B" } }
    });
    await prisma.task.update({
      where: { tenantId_id: { tenantId, id: taskId } },
      data: { title: "Check webhook delivery" }
    });
    await prisma.fact.update({
      where: { tenantId_id: { tenantId, id: factId } },
      data: { valueJson: { value: "Provider B" } }
    });

    expect((await prisma.taskRevision.findMany({
      where: { tenantId, taskId }, orderBy: { captureSeq: "asc" }
    })).map((row) => [row.captureSeq, row.taskRevision, row.status, row.captureKind]))
      .toEqual([[1, 1, "open", "write"], [2, 2, "blocked", "write"]]);
    expect((await prisma.factRevision.findMany({
      where: { tenantId, factId }, orderBy: { captureSeq: "asc" }
    })).map((row) => [row.captureSeq, row.valueJson, row.captureKind]))
      .toEqual([[1, { value: "Provider A" }, "write"], [2, { value: "Provider B" }, "write"]]);

    await expect(prisma.$transaction(async (tx) => {
      await tx.task.update({
        where: { tenantId_id: { tenantId, id: taskId } },
        data: { status: "done", revision: { increment: 1 } }
      });
      await tx.fact.update({
        where: { tenantId_id: { tenantId, id: factId } },
        data: { valueJson: { value: "Rolled back" } }
      });
      throw new Error("rollback both changes");
    })).rejects.toThrow("rollback both changes");
    expect(await prisma.taskRevision.count({ where: { tenantId, taskId } })).toBe(2);
    expect(await prisma.factRevision.count({ where: { tenantId, factId } })).toBe(2);

    await prisma.task.update({
      where: { tenantId_id: { tenantId, id: taskId } },
      data: { title: "Verify webhook delivery" }
    });
    await prisma.fact.update({
      where: { tenantId_id: { tenantId, id: factId } },
      data: { validUntil: new Date(Date.now() - 1_000) }
    });
    expect((await prisma.taskRevision.findMany({
      where: { tenantId, taskId }, orderBy: { captureSeq: "asc" }
    })).map((row) => [row.captureSeq, row.taskRevision, row.title]))
      .toEqual([
        [1, 1, "Check webhook delivery"],
        [2, 2, "Check webhook delivery"],
        [3, 2, "Verify webhook delivery"]
      ]);
    expect((await prisma.factRevision.findMany({
      where: { tenantId, factId }, orderBy: { captureSeq: "asc" }
    })).map((row) => [row.captureSeq, row.validUntil === null])).toEqual([
      [1, true], [2, true], [3, false]
    ]);

    await Promise.all([
      prisma.task.update({
        where: { tenantId_id: { tenantId, id: taskId } }, data: { status: "open" }
      }),
      prisma.task.update({
        where: { tenantId_id: { tenantId, id: taskId } }, data: { status: "done" }
      }),
      prisma.fact.update({
        where: { tenantId_id: { tenantId, id: factId } }, data: { valueJson: { value: "Provider C" } }
      }),
      prisma.fact.update({
        where: { tenantId_id: { tenantId, id: factId } }, data: { valueJson: { value: "Provider D" } }
      })
    ]);
    const taskSnapshots = await prisma.taskRevision.findMany({
      where: { tenantId, taskId }, orderBy: { captureSeq: "asc" }
    });
    const factSnapshots = await prisma.factRevision.findMany({
      where: { tenantId, factId }, orderBy: { captureSeq: "asc" }
    });
    expect(taskSnapshots.map((row) => row.captureSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(taskSnapshots.slice(-2).map((row) => row.status)))
      .toEqual(new Set(["open", "done"]));
    expect((await prisma.task.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: taskId } }
    })).status).toBe(taskSnapshots.at(-1)?.status);
    expect(factSnapshots.map((row) => row.captureSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(factSnapshots.slice(-2).map((row) => JSON.stringify(row.valueJson))))
      .toEqual(new Set(['{"value":"Provider C"}', '{"value":"Provider D"}']));
    expect((await prisma.fact.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: factId } }
    })).valueJson).toEqual(factSnapshots.at(-1)?.valueJson);

    const versionedTask = {
      tenantId, id: taskId, title: "Verify webhook delivery", status: "blocked",
      scope: { scopeType: "org" as const, scopeId: tenantId, projectId: "billing" },
      expectedRevision: 2, operationId: `revision-${suffix}`
    };
    await upsertTask(versionedTask, taskOperationOptions(versionedTask, "actor-a"));
    const versionedSnapshot = await prisma.taskRevision.findFirstOrThrow({
      where: { tenantId, taskId }, orderBy: { captureSeq: "desc" }
    });
    expect(versionedSnapshot).toMatchObject({ captureSeq: 6, taskRevision: 3, status: "blocked" });
    expect(await prisma.continuityOperation.count({ where: { tenantId,
      targetType: "task", targetId: taskId } })).toBe(1);
    expect(await prisma.taskRevision.count({ where: { tenantId: otherTenantId, taskId } })).toBe(1);
    expect(await prisma.factRevision.count({ where: { tenantId: otherTenantId, factId } })).toBe(1);

    await prisma.task.delete({ where: { tenantId_id: { tenantId, id: taskId } } });
    await prisma.fact.delete({ where: { tenantId_id: { tenantId, id: factId } } });
    expect(await prisma.taskRevision.count({ where: { tenantId, taskId } })).toBe(7);
    expect(await prisma.factRevision.count({ where: { tenantId, factId } })).toBe(6);
    expect((await prisma.taskRevision.findFirstOrThrow({
      where: { tenantId, taskId }, orderBy: { captureSeq: "desc" }
    })).captureKind).toBe("delete");
    expect((await prisma.factRevision.findFirstOrThrow({
      where: { tenantId, factId }, orderBy: { captureSeq: "desc" }
    })).captureKind).toBe("delete");
    expect(await prisma.taskRevision.count({ where: { tenantId: otherTenantId, taskId } })).toBe(1);
    expect(await prisma.factRevision.count({ where: { tenantId: otherTenantId, factId } })).toBe(1);
  }, 30_000);
});
