import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { upsertVectorRecord } from "@one-brain/continuity-writes/test-fixtures";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("brain_search decision and task visibility", () => {
  it("never returns another member's private or any archived decision or task", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `search-visibility-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const memberId = `member-${suffix}`;
    const orgScope = { scopeType: "org", scopeId: tenantId };
    const ownerScope = { scopeType: "individual", scopeId: ownerId };
    const now = Math.floor(Date.now() / 1000);
    const search = (actorId: string, role: string) => dispatchToolCall(
      { tool: "brain_search", input: { tenantId, scope: orgScope, query: "zephyr", limit: 50 } },
      undefined,
      { claims: { sub: actorId, tenant_id: tenantId, roles: [role], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `search-visibility-${actorId}` } }
    );

    await prisma.tenant.create({ data: { id: tenantId, name: "Search visibility fixture" } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: memberId, email: `${memberId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: memberId, tenantId, role: "member" }
    ] });
    try {
      await prisma.decision.createMany({ data: [
        { id: `shared-decision-${suffix}`, tenantId, title: "zephyr shared decision", status: "open", ...orgScope },
        { id: `private-decision-${suffix}`, tenantId, title: "zephyr private decision", status: "open", ...ownerScope },
        { id: `archived-decision-${suffix}`, tenantId, title: "zephyr archived decision", status: "archived",
          archivedFromStatus: "open", ...orgScope }
      ] });
      await prisma.task.createMany({ data: [
        { id: `shared-task-${suffix}`, tenantId, title: "zephyr shared task", status: "open", ...orgScope },
        { id: `private-task-${suffix}`, tenantId, title: "zephyr private task", status: "open", ...ownerScope },
        { id: `archived-task-${suffix}`, tenantId, title: "zephyr archived task", status: "archived",
          archivedFromStatus: "open", ...orgScope }
      ] });
      for (const [sourceTable, kind] of [["decisions", "decision"], ["tasks", "task"]] as const) {
        for (const visibility of ["shared", "private", "archived"]) {
          await upsertVectorRecord({
            tenantId, sourceTable, sourceId: `${visibility}-${kind}-${suffix}`,
            chunkText: `zephyr ${visibility} ${kind}`, metadata: {}
          });
        }
      }

      const memberResult = JSON.stringify((await search(memberId, "member")).output);
      expect(memberResult).toContain(`shared-decision-${suffix}`);
      expect(memberResult).toContain(`shared-task-${suffix}`);
      expect(memberResult).not.toContain(`private-decision-${suffix}`);
      expect(memberResult).not.toContain(`private-task-${suffix}`);
      expect(memberResult).not.toContain(`archived-decision-${suffix}`);
      expect(memberResult).not.toContain(`archived-task-${suffix}`);

      const ownerResult = JSON.stringify((await search(ownerId, "owner")).output);
      expect(ownerResult).toContain(`private-decision-${suffix}`);
      expect(ownerResult).toContain(`private-task-${suffix}`);
      expect(ownerResult).not.toContain(`archived-decision-${suffix}`);
      expect(ownerResult).not.toContain(`archived-task-${suffix}`);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
