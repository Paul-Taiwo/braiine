import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { StateDiffOutputSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { taskOperationOptions, upsertTask } from "@one-brain/continuity-writes/test-fixtures";
import { projectWorkingState } from "../../ingest-service/src/projections.js";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("state diff version and access boundaries", () => {
  it("advances a resume version for an audited browser task write exactly once", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `browser-state-version-${suffix}`;
    const actorId = `actor-${suffix}`;
    const taskId = `task-${suffix}`;
    const scope = { scopeType: "individual" as const, scopeId: actorId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read"], iat: now, exp: now + 3600, jti: `browser-state-version-${suffix}` };
    const call = (tool: "brain_resume_state" | "brain_state_diff", input: Record<string, unknown>) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });
    await prisma.tenant.create({ data: { id: tenantId, name: "Browser state-version fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    await prisma.task.create({ data: {
      id: taskId, tenantId, title: "Review release", status: "open",
      scopeType: "individual", scopeId: actorId, storedBy: actorId
    } });
    try {
      const before = (await call("brain_resume_state", {})).output as { stateVersion: string };
      const write = {
        id: taskId, tenantId, title: "Review release", status: "blocked" as const,
        expectedRevision: 1, operationId: `op-${suffix}`, storedBy: actorId, scope
      };
      const options = {
        ...taskOperationOptions(write, actorId),
        auditEvent: { eventType: "knowledge.task_status_changed",
          sourceType: "platform-api", sourceRef: `task://${taskId}` }
      };
      await upsertTask(write, options);
      const after = (await call("brain_resume_state", {})).output as { stateVersion: string };
      expect(after.stateVersion).not.toBe(before.stateVersion);
      const audit = await prisma.eventLog.findFirstOrThrow({
        where: { tenantId, eventType: "knowledge.task_status_changed", sourceRef: `task://${taskId}` },
        select: { id: true }
      });
      const diff = StateDiffOutputSchema.parse((await call("brain_state_diff", {
        fromVersion: before.stateVersion, toVersion: after.stateVersion
      })).output);
      expect(diff.changes.map((row) => row.key)).toEqual([audit.id]);
      await upsertTask(write, options);
      const retried = (await call("brain_resume_state", {})).output as { stateVersion: string };
      expect(retried.stateVersion).toBe(after.stateVersion);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.taskOperation.deleteMany({ where: { tenantId } });
      await prisma.$executeRaw`DELETE FROM vector_records WHERE tenant_id = ${tenantId}`;
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.commitment.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.delete({ where: { id: actorId } });
    }
  }, 30_000);

  it("diffs real resume versions in projection order without crossing project or ACL boundaries", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `state-version-${suffix}`;
    const actorId = `actor-${suffix}`;
    const projectId = `project-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ["member"],
      scopes: ["brain.read"], iat: now, exp: now + 3600, jti: `state-version-${suffix}` };
    const call = (tool: "brain_resume_state" | "brain_state_diff", input: Record<string, unknown>) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });
    const resume = async () => (await call("brain_resume_state", {})).output as { stateVersion: string };
    const diff = async (fromVersion: string, toVersion: string) =>
      StateDiffOutputSchema.parse((await call("brain_state_diff", { fromVersion, toVersion })).output);

    await prisma.tenant.create({ data: { id: tenantId, name: "State version fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    try {
      const start = await resume();
      expect(start.stateVersion).toBe(`org:${tenantId}:v0`);
      const events = [
        { id: `first-${suffix}`, projectId, actorId, createdAt: new Date(Date.now() - 1_000) },
        { id: `other-${suffix}`, projectId: `other-${projectId}`, actorId,
          createdAt: new Date(Date.now() - 4_000) },
        { id: `denied-${suffix}`, projectId, actorId,
          createdAt: new Date(Date.now() - 3_000) },
        { id: `last-${suffix}`, projectId, actorId,
          createdAt: new Date(Date.now() - 2_000) }
      ];
      for (const event of events) {
        await prisma.eventLog.create({ data: {
          ...event, tenantId, scopeType: "org", scopeId: tenantId,
          eventType: "task.updated", idempotencyKey: event.id
        } });
      }
      const project = async (event: (typeof events)[number]) => projectWorkingState({
        id: event.id, tenant_id: tenantId, scope_type: "org", scope_id: tenantId,
        project_id: event.projectId, workflow_id: null, entity_id: null,
        event_type: "task.updated", actor_id: actorId, source_ref: null, payload_json: {}
      });
      await project(events[0]!);
      const first = await resume();
      expect(first.stateVersion).toBe(`org:${tenantId}:v1`);
      for (const event of events.slice(1)) await project(event);
      const last = await resume();
      expect(last.stateVersion).toBe(`org:${tenantId}:v4`);
      await prisma.aclRule.create({ data: {
        id: `deny-${suffix}`, tenantId, resourceType: "event", resourceId: events[2]!.id,
        subjectType: "principal", subjectId: actorId, effect: "deny"
      } });
      const auditIds = new Map((await prisma.eventLog.findMany({ where: {
        tenantId, kind: "audit", sourceRef: { startsWith: "event://" }
      }, select: { id: true, sourceRef: true } })).map((row) => [row.sourceRef, row.id]));
      expect((await diff(start.stateVersion, last.stateVersion)).changes.map((row) => row.key))
        .toEqual([auditIds.get(`event://${events[0]!.id}`), auditIds.get(`event://${events[3]!.id}`)]);
      expect((await diff(first.stateVersion, last.stateVersion)).changes.map((row) => row.key))
        .toEqual([auditIds.get(`event://${events[3]!.id}`)]);
      await expect(diff(`org:${tenantId}:v5`, last.stateVersion))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await expect(diff(`org:${tenantId}:v0`, `org:foreign-${tenantId}:v4`))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      const pageIds = Array.from({ length: 55 }, (_, index) =>
        `version-page-${String(index).padStart(2, "0")}-${suffix}`);
      await prisma.eventLog.createMany({ data: pageIds.map((id) => ({
        id, tenantId, scopeType: "org", scopeId: tenantId, projectId,
        eventType: "task.updated", actorId, idempotencyKey: id
      })) });
      for (const id of pageIds) await project({
        id, projectId, actorId, createdAt: new Date()
      });
      const pagedEnd = (await resume()).stateVersion;
      const firstPage = await diff(last.stateVersion, pagedEnd);
      expect(firstPage.changes).toHaveLength(50);
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.nextFromVersion).toBe(`org:${tenantId}:v54`);
      const secondPage = await diff(firstPage.nextFromVersion!, pagedEnd);
      expect(secondPage.changes).toHaveLength(5);
      expect(secondPage.hasMore).toBe(false);
      const pageAuditIds = new Map((await prisma.eventLog.findMany({ where: {
        tenantId, kind: "audit", sourceRef: { in: pageIds.map((id) => `event://${id}`) }
      }, select: { id: true, sourceRef: true } })).map((row) => [row.sourceRef, row.id]));
      expect([...firstPage.changes, ...secondPage.changes].map((row) => row.key))
        .toEqual(pageIds.map((id) => pageAuditIds.get(`event://${id}`)));

      const baselineScope = { scopeType: "org" as const, scopeId: `baseline-${tenantId}` };
      await prisma.workingState.create({ data: {
        tenantId, scopeType: "org", scopeId: baselineScope.scopeId,
        stateKey: "last_event", version: 1n, sourceEventId: events[0]!.id
      } });
      await prisma.workingStateRevision.update({
        where: { tenantId_scopeType_scopeId_stateKey_version: {
          tenantId, scopeType: "org", scopeId: baselineScope.scopeId,
          stateKey: "last_event", version: 1n
        } },
        data: { captureKind: "baseline" }
      });
      await expect(call("brain_state_diff", {
        scope: baselineScope, fromVersion: `org:${baselineScope.scopeId}:v0`,
        toVersion: `org:${baselineScope.scopeId}:v1`
      })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      await prisma.eventLog.delete({ where: { id: auditIds.get(`event://${events[3]!.id}`)! } });
      await expect(diff(first.stateVersion, last.stateVersion))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.delete({ where: { id: actorId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);

  it("filters project and event ACLs, and rejects unresolvable or foreign boundaries", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `state-diff-scope-${suffix}`;
    const actorId = `actor-${suffix}`;
    const projectId = `project-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const ids = {
      start: `start-${suffix}`, allowed: `allowed-${suffix}`,
      denied: `denied-${suffix}`, otherProject: `other-${suffix}`,
      ownProjectless: `own-projectless-${suffix}`,
      foreignProjectless: `foreign-projectless-${suffix}`,
      end: `end-${suffix}`
    };
    const read = async (fromVersion: string, toVersion: string) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({
        tool: "brain_state_diff",
        input: { tenantId, scope, fromVersion, toVersion }
      }, undefined, { claims: {
        sub: actorId, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `state-diff-${randomUUID()}`
      } });
    };
    const changes = async (fromVersion: string, toVersion: string) => {
      const response = await read(fromVersion, toVersion);
      return StateDiffOutputSchema.parse(response.output).changes.map((row) => row.key);
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "State diff scope fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "member" } });

    try {
      const baseTime = Date.now() - 60_000;
      await prisma.eventLog.createMany({ data: [
        { id: ids.start, tenantId, scopeType: "org", scopeId: tenantId, projectId,
          eventType: "task.updated", actorId, createdAt: new Date(baseTime),
          idempotencyKey: `start-${suffix}` },
        { id: ids.allowed, tenantId, scopeType: "org", scopeId: tenantId, projectId,
          eventType: "decision.updated", actorId, createdAt: new Date(baseTime + 1_000),
          idempotencyKey: `allowed-${suffix}` },
        { id: ids.denied, tenantId, scopeType: "org", scopeId: tenantId, projectId,
          eventType: "fact.updated", actorId, createdAt: new Date(baseTime + 2_000),
          idempotencyKey: `denied-${suffix}` },
        { id: ids.ownProjectless, tenantId, scopeType: "org", scopeId: tenantId,
          eventType: "task.updated", actorId, createdAt: new Date(baseTime + 2_500),
          idempotencyKey: `own-projectless-${suffix}` },
        { id: ids.foreignProjectless, tenantId, scopeType: "org", scopeId: tenantId,
          eventType: "task.updated", actorId: `other-${actorId}`,
          createdAt: new Date(baseTime + 2_600),
          idempotencyKey: `foreign-projectless-${suffix}` },
        { id: ids.otherProject, tenantId, scopeType: "org", scopeId: tenantId,
          projectId: `other-${projectId}`, eventType: "task.updated", actorId,
          createdAt: new Date(baseTime + 3_000), idempotencyKey: `other-${suffix}` },
        { id: ids.end, tenantId, scopeType: "org", scopeId: tenantId, projectId,
          eventType: "task.updated", actorId, createdAt: new Date(baseTime + 4_000),
          idempotencyKey: `end-${suffix}` }
      ] });
      await prisma.aclRule.create({ data: {
        id: `acl-${suffix}`, tenantId, resourceType: "event", resourceId: ids.denied,
        subjectType: "principal", subjectId: actorId, effect: "deny"
      } });

      expect(await changes("none", "latest"))
        .toEqual([ids.start, ids.allowed, ids.ownProjectless, ids.end]);
      expect(await changes(ids.start, ids.end))
        .toEqual([ids.allowed, ids.ownProjectless, ids.end]);
      await expect(read(ids.otherProject, ids.end)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await expect(read(`org:${tenantId}:v2`, `org:${tenantId}:v3`))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      await prisma.aclRule.create({ data: {
        id: `acl-all-${suffix}`, tenantId, resourceType: "event", resourceId: "*",
        subjectType: "principal", subjectId: actorId, effect: "deny"
      } });
      expect(await changes("none", "latest")).toEqual([]);

      await prisma.aclRule.delete({ where: { id: `acl-all-${suffix}` } });
      const pageIds = Array.from({ length: 55 }, (_, index) =>
        `page-${String(index).padStart(2, "0")}-${suffix}`);
      await prisma.eventLog.createMany({ data: pageIds.map((id) => ({
        id, tenantId, scopeType: "org", scopeId: tenantId, projectId,
        eventType: "task.updated", actorId,
        createdAt: new Date(baseTime + 10_000), idempotencyKey: id
      })) });
      const firstPage = StateDiffOutputSchema.parse((await read("none", "latest")).output);
      expect(firstPage.changes).toHaveLength(50);
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.nextFromVersion).toBe(firstPage.changes.at(-1)?.key);
      const secondPage = StateDiffOutputSchema.parse((await read(
        firstPage.nextFromVersion!, "latest"
      )).output);
      expect(secondPage.changes).toHaveLength(9);
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.nextFromVersion).toBeNull();
      expect([...firstPage.changes, ...secondPage.changes].map((row) => row.key))
        .toEqual([ids.start, ids.allowed, ids.ownProjectless, ids.end, ...pageIds]);
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.delete({ where: { id: actorId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
