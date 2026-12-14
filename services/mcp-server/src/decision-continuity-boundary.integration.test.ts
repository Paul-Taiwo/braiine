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

describe("direct MCP decision continuity boundary", () => {
  it("versions changed decisions once and rejects same-ID cross-scope overwrites", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `decision-boundary-${suffix}`;
    const actorId = `actor-${suffix}`;
    const decisionId = `decision-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: `decision-boundary-${suffix}` };
    const call = (tool: "brain_resume_state" | "brain_state_diff" | "brain_record_decision", input: Record<string, unknown> = {}) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });

    await prisma.tenant.create({ data: { id: tenantId, name: "Direct decision boundary fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    try {
      const before = (await call("brain_resume_state")).output as { stateVersion: string };
      const first = { id: decisionId, title: "Choose provider", rationale: "Alpha fits", status: "accepted" };
      await call("brain_record_decision", first);
      const created = (await call("brain_resume_state")).output as { stateVersion: string };
      expect(created.stateVersion).toBe(`individual:${actorId}:v1`);
      await expect(call("brain_record_decision", { ...first, rationale: "Unversioned" }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await call("brain_record_decision", { ...first, rationale: "Beta fits", expectedRevision: 1 });
      const changed = (await call("brain_resume_state")).output as { stateVersion: string };
      expect(changed.stateVersion).toBe(`individual:${actorId}:v2`);
      await call("brain_record_decision", { ...first, rationale: "Beta fits" });
      expect(((await call("brain_resume_state")).output as { stateVersion: string }).stateVersion)
        .toBe(changed.stateVersion);
      const events = await prisma.eventLog.findMany({
        where: { tenantId, sourceRef: `decision://${decisionId}` }, select: { id: true, eventType: true },
        orderBy: { createdAt: "asc" }
      });
      expect(events.map((event) => event.eventType)).toEqual(["knowledge.decision_created", "knowledge.decision_updated"]);
      expect(await prisma.eventLog.count({ where: { tenantId, eventType: "auto.brain_record_decision" } })).toBe(0);
      const diff = (await call("brain_state_diff", {
        fromVersion: before.stateVersion, toVersion: changed.stateVersion
      })).output as { changes: Array<{ key: string }> };
      expect(diff.changes.map((change) => change.key)).toEqual(events.map((event) => event.id));
      expect((await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } })).rationale)
        .toBe("Beta fits");

      const otherId = `org-decision-${suffix}`;
      await prisma.decision.create({ data: {
        id: otherId, tenantId, title: "Shared decision", rationale: "Shared rationale", status: "accepted",
        scopeType: "org", scopeId: tenantId, storedBy: actorId
      } });
      await expect(call("brain_record_decision", { ...first, id: otherId, rationale: "Private overwrite" }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect((await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: otherId } } })).rationale)
        .toBe("Shared rationale");
      expect(((await call("brain_resume_state")).output as { stateVersion: string }).stateVersion)
        .toBe(changed.stateVersion);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
    }
  }, 30_000);
});
