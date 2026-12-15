import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { FactHistoryOutputSchema } from "@one-brain/contracts";
import { commit, prepare, withContinuityClock } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("fact history resource ACL", () => {
  it("anchors an expired same-key chain at the newest fact when creation times tie", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `fact-history-order-${suffix}`;
    const userId = `owner-${suffix}`;
    const firstId = `a-older-${suffix}`;
    const secondId = `z-newer-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const principal = { kind: "user" as const, userId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${suffix}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    try {
      const fixed = new Date("2026-10-24T12:00:00.000Z");
      await withContinuityClock(() => fixed, async () => {
        for (const [id, value] of [[firstId, "copper-77"], [secondId, "summit-89"]]) {
          await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
            fact: { id, tenantId, key: "deploy.region", valueJson: { value }, scope } }));
        }
        await commit(await prepare({ kind: "fact.archive", operationKey: randomUUID(), principal,
          tenantId, factId: secondId, expectedRevision: 1 }));
        const claims = { sub: userId, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read"], iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600, jti: randomUUID() };
        const response = await dispatchToolCall({ tool: "brain_fact_history", input: {
          tenantId, scope, factKey: "deploy.region" } }, undefined, { claims });
        expect(FactHistoryOutputSchema.parse(response.output).history.map((fact) => fact.valueJson))
          .toEqual([{ value: "summit-89" }, { value: "copper-77" }]);
      });
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.factRevision.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
      await prisma.user.delete({ where: { id: userId } });
    }
  });
  it("does not return denied current facts or denied ancestors", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `fact-history-acl-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const memberId = `member-${suffix}`;
    const projectId = `project-${suffix}`;
    const allowedId = `allowed-${suffix}`;
    const deniedId = `denied-${suffix}`;
    const linkedId = `linked-${suffix}`;
    const foreignId = `foreign-${suffix}`;
    const foreignLinkedId = `foreign-linked-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const read = async (factKey: string) => {
      const now = Math.floor(Date.now() / 1000);
      const response = await dispatchToolCall({
        tool: "brain_fact_history",
        input: { tenantId, scope, factKey }
      }, undefined, { claims: {
        sub: memberId, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `fact-history-${randomUUID()}`
      } });
      return FactHistoryOutputSchema.parse(response.output);
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "Fact history ACL fixture" } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: memberId, email: `${memberId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: memberId, tenantId, role: "member" }
    ] });

    try {
      await prisma.fact.createMany({ data: [
        { id: allowedId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "provider.current", valueJson: { value: "Allowed provider" },
          storedBy: ownerId, createdAt: new Date(Date.now() - 60_000) },
        { id: deniedId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "provider.current", valueJson: { value: "Denied provider" },
          storedBy: ownerId, createdAt: new Date() },
        { id: linkedId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "provider.next", valueJson: { value: "Visible next provider" },
          supersedesFactId: deniedId, linkedFactId: deniedId, storedBy: ownerId },
        { id: foreignId, tenantId, projectId: `other-${projectId}`, scopeType: "org", scopeId: tenantId,
          key: "provider.foreign", valueJson: { value: "Other project provider" },
          storedBy: ownerId },
        { id: foreignLinkedId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "provider.cross", valueJson: { value: "Visible cross-link source" },
          supersedesFactId: foreignId, linkedFactId: foreignId, storedBy: ownerId }
      ] });
      await prisma.aclRule.create({ data: {
        id: `acl-${suffix}`, tenantId, resourceType: "fact", resourceId: deniedId,
        subjectType: "principal", subjectId: memberId, effect: "deny"
      } });

      const byKey = await read("provider.current");
      expect(byKey.history.map((fact) => fact.id)).toEqual([allowedId]);
      expect(JSON.stringify(byKey)).not.toContain("Denied provider");

      const throughLink = await read("provider.next");
      expect(throughLink.history.map((fact) => fact.id)).toEqual([linkedId]);
      expect(JSON.stringify(throughLink)).not.toContain("Denied provider");
      expect(JSON.stringify(throughLink)).not.toContain(deniedId);

      const crossProject = await read("provider.cross");
      expect(crossProject.history.map((fact) => fact.id)).toEqual([foreignLinkedId]);
      expect(JSON.stringify(crossProject)).not.toContain(foreignId);

      await prisma.aclRule.create({ data: {
        id: `acl-all-${suffix}`, tenantId, resourceType: "fact", resourceId: "*",
        subjectType: "principal", subjectId: memberId, effect: "deny"
      } });
      expect((await read("provider.current")).history).toEqual([]);
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
