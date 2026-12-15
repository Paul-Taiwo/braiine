import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HandoffStateOutputSchema, ResumeStateOutputSchema, type Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { buildStateHandlers } from "./handlers-state.js";

describe.skipIf(!process.env.DATABASE_URL)("resume state ACL in PostgreSQL", () => {
  it("returns shared records while excluding denied rows and their IDs", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `resume-acl-${suffix}`;
    const actorId = `actor-${suffix}`;
    const projectId = `project-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const denied = {
      task: `task-private-${suffix}`,
      event: `event-private-${suffix}`,
      decision: `decision-private-${suffix}`,
      fact: `fact-private-${suffix}`,
      convention: `convention-private-${suffix}`
    };
    const allowed = {
      task: `task-shared-${suffix}`,
      event: `event-shared-${suffix}`,
      decision: `decision-shared-${suffix}`,
      fact: `fact-shared-${suffix}`,
      convention: `convention-shared-${suffix}`
    };
    await prisma.$transaction(async (tx) => {
      await tx.tenant.create({ data: { id: tenantId, name: "Resume ACL fixture" } });
      await tx.task.createMany({ data: [
        { id: denied.task, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Private work", status: "open" },
        { id: allowed.task, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Shared work", status: "open" }
      ] });
      await tx.eventLog.createMany({ data: [
        { id: denied.event, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          eventType: "private.updated", actorId, idempotencyKey: `private-${suffix}` },
        { id: allowed.event, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          eventType: "shared.updated", actorId, idempotencyKey: `shared-${suffix}` }
      ] });
      await tx.decision.createMany({ data: [
        { id: denied.decision, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Private decision", status: "accepted", storedBy: actorId },
        { id: allowed.decision, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Shared decision", status: "accepted", storedBy: actorId }
      ] });
      await tx.fact.createMany({ data: [
        { id: denied.fact, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "private.fact", valueJson: { value: "private" }, storedBy: actorId },
        { id: allowed.fact, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "shared.fact", valueJson: { value: "shared" }, storedBy: actorId }
      ] });
      await tx.convention.createMany({ data: [
        { id: denied.convention, tenantId, scopeType: "org", scopeId: tenantId,
          key: "private.rule", value: "Private workflow", source: "fixture" },
        { id: allowed.convention, tenantId, scopeType: "org", scopeId: tenantId,
          key: "shared.rule", value: "Shared workflow", source: "fixture" }
      ] });
      await tx.aclRule.createMany({ data: Object.entries(denied).map(([resourceType, resourceId]) => ({
        id: `acl-${resourceType}-${suffix}`, tenantId, resourceType, resourceId,
        subjectType: "principal", subjectId: actorId, effect: "deny"
      })) });
      await tx.workingState.create({ data: {
        tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event",
        sourceEventId: denied.event, version: 7n
      } });
    }, { maxWait: 60_000, timeout: 60_000 });

    const now = Math.floor(Date.now() / 1000);
    const claims: Claims = {
      sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: `resume-acl-${suffix}`
    };
    const output = ResumeStateOutputSchema.parse(await buildStateHandlers(claims).brain_resume_state!({
      tenantId, actorId, scope, profile: "standard"
    }));
    expect(output.openCommitments.map((row) => row.id)).toEqual([allowed.task]);
    expect(output.recentEvents.map((row) => row.id)).toEqual([allowed.event]);
    expect(output.conventions.map((row) => row.value)).toContain("Shared workflow");
    expect(output.summary).toContain("1 decisions, 1 facts");
    expect(output.stateVersion).toContain(":v7");
    for (const id of Object.values(denied)) expect(JSON.stringify(output)).not.toContain(id);
    expect(JSON.stringify(output)).not.toContain("Private workflow");
  });

  it("keeps open work but drops expired and deleted supporting fact references from fresh handoffs", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `handoff-stale-${suffix}`;
    const actorId = `actor-${suffix}`;
    const projectId = `project-${suffix}`;
    const taskId = `task-${suffix}`;
    const factId = `fact-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const now = Math.floor(Date.now() / 1000);
    const claims: Claims = {
      sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: `handoff-stale-${suffix}`
    };
    const readHandoff = async () => HandoffStateOutputSchema.parse(
      await buildStateHandlers(claims).brain_handoff_state!({
        tenantId, actorId, scope, profile: "handoff"
      })
    );

    await prisma.$transaction(async (tx) => {
      await tx.tenant.create({ data: { id: tenantId, name: "Stale handoff fixture" } });
      await tx.task.create({ data: {
        id: taskId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Investigate provider recovery", status: "blocked", storedBy: actorId
      } });
      await tx.fact.create({ data: {
        id: factId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        key: "provider.current", valueJson: { value: "Old provider" },
        confidence: 0.99, storedBy: actorId
      } });
    });

    try {
      const before = await readHandoff();
      expect(before.evidenceRefs).toContain(`task://${taskId}`);
      expect(before.evidenceRefs).toContain(`fact://${factId}`);

      await prisma.fact.update({
        where: { tenantId_id: { tenantId, id: factId } },
        data: { validUntil: new Date(Date.now() - 1_000) }
      });
      const expired = await readHandoff();
      expect(expired.openCommitments.map((task) => task.id)).toEqual([taskId]);
      expect(expired.keyFacts).toEqual([]);
      expect(expired.evidenceRefs).toEqual([`task://${taskId}`]);
      expect(expired.brief).not.toContain("Old provider");
      expect(expired.gaps).toContain("No facts stored — this may be a new scope.");

      await prisma.fact.delete({ where: { tenantId_id: { tenantId, id: factId } } });
      const deleted = await readHandoff();
      expect(deleted.openCommitments.map((task) => task.id)).toEqual([taskId]);
      expect(deleted.evidenceRefs).toEqual([`task://${taskId}`]);
      expect(deleted.brief).not.toContain("Old provider");
    } finally {
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });
});
