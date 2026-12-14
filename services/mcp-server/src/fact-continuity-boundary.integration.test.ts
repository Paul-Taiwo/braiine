import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("direct MCP fact continuity boundary", () => {
  it("versions each changed fact once so a fresh agent can diff exact writes", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `fact-boundary-${suffix}`;
    const actorId = `actor-${suffix}`;
    const factId = `fact-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: `fact-boundary-${suffix}` };
    const read = (tool: "brain_resume_state" | "brain_state_diff", input: Record<string, unknown> = {}) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });
    const write = (input: Record<string, unknown>) =>
      dispatchToolCall({ tool: "brain_upsert_fact", input }, undefined, { claims });

    await prisma.tenant.create({ data: { id: tenantId, name: "Direct fact boundary fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    try {
      const before = (await read("brain_resume_state")).output as { stateVersion: string };
      const first = { id: factId, tenantId, scope, key: "provider", valueJson: { value: "Alpha" },
        storedBy: actorId, conflictStrategy: "always_insert" as const };
      await write(first);
      const created = (await read("brain_resume_state")).output as { stateVersion: string };
      expect(created.stateVersion).toBe(`individual:${actorId}:v1`);
      await expect(write({ ...first, valueJson: { value: "Unversioned" } }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await expect(write({ ...first, valueJson: { value: "Stale" }, expectedRevision: 0 }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await write({ ...first, valueJson: { value: "Beta" }, expectedRevision: 1 });
      const changed = (await read("brain_resume_state")).output as { stateVersion: string };
      expect(changed.stateVersion).toBe(`individual:${actorId}:v2`);
      await write({ ...first, valueJson: { value: "Beta" } });
      const retried = (await read("brain_resume_state")).output as { stateVersion: string };
      expect(retried.stateVersion).toBe(changed.stateVersion);

      const events = await prisma.eventLog.findMany({
        where: { tenantId, sourceRef: `fact://${factId}` }, select: { id: true, eventType: true },
        orderBy: { createdAt: "asc" }
      });
      expect(events.map((event) => event.eventType)).toEqual(["knowledge.fact_created", "knowledge.fact_updated"]);
      expect(await prisma.eventLog.count({ where: { tenantId, eventType: "auto.brain_upsert_fact" } })).toBe(0);
      const diff = (await read("brain_state_diff", {
        fromVersion: before.stateVersion, toVersion: changed.stateVersion
      })).output as { changes: Array<{ key: string }> };
      expect(diff.changes.map((change) => change.key)).toEqual(events.map((event) => event.id));
      expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: factId } } })).valueJson)
        .toEqual({ value: "Beta" });

      const otherId = `org-fact-${suffix}`;
      await prisma.fact.create({ data: {
        id: otherId, tenantId, key: "org.provider", valueJson: { value: "Shared" },
        scopeType: "org", scopeId: tenantId, storedBy: actorId
      } });
      await expect(write({ ...first, id: otherId, key: "org.provider", valueJson: { value: "Private overwrite" } }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: otherId } } })).valueJson)
        .toEqual({ value: "Shared" });
      expect(((await read("brain_resume_state")).output as { stateVersion: string }).stateVersion)
        .toBe(changed.stateVersion);

      const spoofedOwner = `connection:spoof-${suffix}`;
      const spoofedFactId = `spoofed-fact-${suffix}`;
      const spoofedDecisionId = `spoofed-decision-${suffix}`;
      const spoofedTaskId = `spoofed-task-${suffix}`;
      await write({ ...first, id: spoofedFactId, key: "ownership.fact", storedBy: spoofedOwner });
      await dispatchToolCall({ tool: "brain_record_decision", input: {
        id: spoofedDecisionId, tenantId, scope, title: "Ownership decision",
        rationale: "Caller identity must win", storedBy: spoofedOwner
      } }, undefined, { claims });
      await dispatchToolCall({ tool: "brain_record_task", input: {
        id: spoofedTaskId, tenantId, scope, title: "Ownership task",
        status: "open", storedBy: spoofedOwner, operationId: `ownership-${suffix}`
      } }, undefined, { claims });
      const taskRetry = await dispatchToolCall({ tool: "brain_record_task", input: {
        id: spoofedTaskId, tenantId, scope, title: "Ownership task",
        status: "open", storedBy: `connection:other-${suffix}`, operationId: `ownership-${suffix}`
      } }, undefined, { claims });
      expect(taskRetry.output).toMatchObject({ alreadyApplied: true });
      expect(await prisma.continuityOperation.count({ where: {
        tenantId, targetType: "task", targetId: spoofedTaskId
      } })).toBe(1);
      expect((await prisma.fact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: spoofedFactId } }
      })).storedBy).toBe(actorId);
      expect((await prisma.decision.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: spoofedDecisionId } }
      })).storedBy).toBe(actorId);
      expect((await prisma.task.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: spoofedTaskId } }
      })).storedBy).toBe(actorId);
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
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
    }
  }, 30_000);
});
