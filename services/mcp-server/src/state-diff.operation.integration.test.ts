import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";
import { commit, prepare } from "../../../packages/continuity-writes/src/index.js";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("operation-key state diff", () => {
  it("writes a task with one scope version and one audit event", async () => {
    const suffix = randomUUID();
    const tenantId = `task-diff-${suffix}`;
    const userId = `actor-${suffix}`;
    const taskId = `task-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: userId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${suffix}@example.test` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    try {
      await dispatchToolCall({ tool: "brain_record_task", input: {
        id: taskId, tenantId, title: "Review access policy", status: "open", scope
      } }, undefined, { claims });
      expect(await prisma.workingState.findFirstOrThrow({ where: {
        tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event"
      } })).toMatchObject({ version: 1n });
      expect(await prisma.eventLog.findMany({ where: { tenantId,
        eventType: { startsWith: "knowledge." } }, select: { eventType: true } }))
        .toEqual([{ eventType: "knowledge.task_created" }]);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.commitment.deleteMany({ where: { tenantId } });
      await prisma.taskRevision.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.delete({ where: { id: userId } });
    }
  });
  it("returns every accessible audit in one scope version", async () => {
    const suffix = randomUUID();
    const tenantId = `diff-operation-${suffix}`;
    const userId = `actor-${suffix}`;
    const oldId = `old-${suffix}`;
    const newId = `new-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const principal = { kind: "user" as const, userId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: userId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read"], iat: now, exp: now + 3600, jti: suffix };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${suffix}@example.test` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    try {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: { id: oldId, tenantId, key: "review.rule", valueJson: { value: "old" }, scope } }));
      const operationKey = randomUUID();
      await commit(await prepare({ kind: "fact.create", operationKey, principal,
        fact: { id: newId, tenantId, key: "review.rule", valueJson: { value: "new" },
          scope, supersedesFactId: oldId } }));
      const events = await prisma.eventLog.findMany({ where: { tenantId, operationKey }, select: { id: true } });
      expect(events).toHaveLength(2);
      const diff = (await dispatchToolCall({ tool: "brain_state_diff", input: {
        tenantId, actorId: userId, scope, fromVersion: `org:${tenantId}:v1`, toVersion: `org:${tenantId}:v2`
      } }, undefined, { claims })).output as { changes: Array<{ key: string }> };
      expect(diff.changes.map((row) => row.key).sort()).toEqual(events.map((row) => row.id).sort());
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.factRevision.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
      await prisma.user.delete({ where: { id: userId } });
    }
  });
});
