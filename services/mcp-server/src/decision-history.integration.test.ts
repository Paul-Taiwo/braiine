import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { upsertDecision } from "@one-brain/continuity-writes/test-fixtures";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("decision history through native MCP dispatch", () => {
  it("returns only authorized revisions, paginates, and rejects a removed member", async () => {
    const suffix = randomUUID();
    const tenantId = `decision-history-${suffix}`;
    const foreignTenantId = `decision-history-foreign-${suffix}`;
    const decisionId = `decision-${suffix}`;
    const ownerId = randomUUID();
    const memberId = randomUUID();
    const foreignId = randomUUID();
    const claims = (sub: string, tenant: string) => ({
      sub,
      tenant_id: tenant,
      roles: ["member"],
      scopes: ["brain.read"],
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      jti: `decision-history-${randomUUID()}`
    });
    const read = (sub: string, tenant: string, input: Record<string, unknown>) => dispatchToolCall({
      tool: "brain_decision_history",
      input: { tenantId, decisionId, ...input }
    }, undefined, { claims: claims(sub, tenant) });
    const orgScope = { scopeType: "org" as const, scopeId: tenantId, projectId: "billing" };
    const privateScope = { scopeType: "individual" as const, scopeId: ownerId, projectId: "billing" };

    await prisma.tenant.createMany({ data: [
      { id: tenantId, name: "Decision history fixture" },
      { id: foreignTenantId, name: "Foreign decision history fixture" }
    ] });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: memberId, email: `${memberId}@test.local` },
      { id: foreignId, email: `${foreignId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: memberId, tenantId, role: "member" },
      { userId: foreignId, tenantId: foreignTenantId, role: "member" }
    ] });

    try {
      const base = {
        id: decisionId,
        tenantId,
        title: "Hold replay",
        status: "accepted",
        storedBy: ownerId
      };
      await upsertDecision({ ...base, rationale: "Private investigation", scope: privateScope });
      // Simulate a legacy scope migration below the public upsert boundary so
      // the history reader still has revisions from several past scopes.
      await prisma.decision.update({
        where: { tenantId_id: { tenantId, id: decisionId } },
        data: { rationale: "Shared plan", scopeType: orgScope.scopeType,
          scopeId: orgScope.scopeId, projectId: orgScope.projectId }
      });
      await upsertDecision({ ...base, rationale: "Shared plan after review", scope: orgScope });
      await prisma.decision.update({
        where: { tenantId_id: { tenantId, id: decisionId } },
        data: { rationale: "Second project", projectId: "renewals" }
      });

      const first = (await read(memberId, tenantId, { scope: orgScope, limit: 1 })).output as {
        history: Array<{ revision: number; rationale: string; captureKind: string }>;
        nextBeforeRevision: number | null;
      };
      expect(first.history).toMatchObject([{ revision: 3, rationale: "Shared plan after review", captureKind: "write" }]);
      expect(first.nextBeforeRevision).toBe(3);

      const second = (await read(memberId, tenantId, {
        scope: orgScope, limit: 1, beforeRevision: first.nextBeforeRevision
      })).output as typeof first;
      expect(second.history).toMatchObject([{ revision: 2, rationale: "Shared plan" }]);
      expect(second.nextBeforeRevision).toBeNull();

      const privateAttempt = (await read(memberId, tenantId, {
        actorId: ownerId, scope: privateScope
      })).output as typeof first;
      expect(privateAttempt.history).toEqual([]);

      const ownerPrivate = (await read(ownerId, tenantId, { scope: privateScope })).output as typeof first;
      expect(ownerPrivate.history).toMatchObject([{ revision: 1, rationale: "Private investigation" }]);
      const otherProject = (await read(memberId, tenantId, {
        scope: { ...orgScope, projectId: "renewals" }
      })).output as typeof first;
      expect(otherProject.history).toMatchObject([{ revision: 4, rationale: "Second project" }]);

      await prisma.decision.delete({ where: { tenantId_id: { tenantId, id: decisionId } } });
      const deleted = (await read(memberId, tenantId, {
        scope: { ...orgScope, projectId: "renewals" }
      })).output as typeof first;
      expect(deleted.history[0]).toMatchObject({ revision: 5, captureKind: "delete" });

      await expect(read(foreignId, foreignTenantId, { scope: orgScope })).rejects.toMatchObject({
        code: "TENANT_MISMATCH"
      });

      await prisma.aclRule.create({ data: {
        id: `acl-${suffix}`, tenantId, resourceType: "decision", resourceId: decisionId,
        subjectType: "principal", subjectId: memberId, effect: "deny"
      } });
      const denied = (await read(memberId, tenantId, { scope: orgScope })).output as typeof first;
      expect(denied.history).toEqual([]);
      expect(denied.nextBeforeRevision).toBeNull();

      await prisma.userTenantMembership.delete({
        where: { userId_tenantId: { userId: memberId, tenantId } }
      });
      await expect(read(memberId, tenantId, { scope: orgScope })).rejects.toMatchObject({
        code: "TENANT_MISMATCH"
      });
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId: { in: [tenantId, foreignTenantId] } } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId, foreignId] } } });
    }
  }, 30_000);
});
