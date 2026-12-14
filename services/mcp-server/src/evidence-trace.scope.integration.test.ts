import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { EvidenceTraceOutputSchema } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall, handleMcpRequest } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("evidence trace scope and ACL", () => {
  it("does not disclose another actor's private trace or out-of-scope event links", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `evidence-scope-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const memberId = `member-${suffix}`;
    const projectId = `project-${suffix}`;
    const privateTraceId = `private-trace-${suffix}`;
    const unlinkedTraceId = `unlinked-trace-${suffix}`;
    const sharedTraceId = `shared-trace-${suffix}`;
    const privateEventId = `private-event-${suffix}`;
    const sharedEventId = `shared-event-${suffix}`;
    const privateLinkId = `private-link-${suffix}`;
    const sharedLinkId = `shared-link-${suffix}`;
    const read = async (actorId: string, traceId: string, scope: {
      scopeType: "individual" | "org"; scopeId: string; projectId: string
    }) => {
      const now = Math.floor(Date.now() / 1000);
      const result = await dispatchToolCall({
        tool: "brain_evidence_trace", input: { tenantId, traceId, scope }
      }, undefined, { claims: {
        sub: actorId, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `evidence-${randomUUID()}`
      } });
      return EvidenceTraceOutputSchema.parse(result.output);
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "Evidence scope fixture" } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: memberId, email: `${memberId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: memberId, tenantId, role: "member" }
    ] });

    try {
      await prisma.packetTrace.createMany({ data: [privateTraceId, unlinkedTraceId, sharedTraceId]
        .map((id) => ({ id, tenantId, packetId: id, actorId: ownerId,
          inputJson: { tool: "brain_context_packet" }, retrievalTraceJson: {},
          policyTraceJson: {}, outputMetaJson: {} })) });
      await prisma.eventLog.createMany({ data: [
        { id: privateEventId, tenantId, scopeType: "individual", scopeId: ownerId,
          projectId, eventType: "fact.updated", actorId: ownerId,
          idempotencyKey: `private-${suffix}` },
        { id: sharedEventId, tenantId, scopeType: "org", scopeId: tenantId,
          projectId, eventType: "decision.updated", actorId: ownerId,
          idempotencyKey: `shared-${suffix}` }
      ] });
      await prisma.eventLink.createMany({ data: [
        { id: privateLinkId, tenantId, eventId: privateEventId,
          linkType: "supports", targetRef: `trace://${privateTraceId}` },
        { id: sharedLinkId, tenantId, eventId: sharedEventId,
          linkType: "supports", targetRef: `trace://${sharedTraceId}` }
      ] });

      const memberScope = { scopeType: "individual" as const, scopeId: memberId, projectId };
      const ownerScope = { scopeType: "individual" as const, scopeId: ownerId, projectId };
      const orgScope = { scopeType: "org" as const, scopeId: tenantId, projectId };
      expect((await read(memberId, privateTraceId, memberScope)).links).toEqual([]);
      expect((await read(memberId, unlinkedTraceId, memberScope)).links).toEqual([]);
      expect((await read(ownerId, privateTraceId, ownerScope)).links.map((link) => link.id))
        .toEqual([privateLinkId]);
      expect((await read(ownerId, unlinkedTraceId, ownerScope)).links.map((link) => link.id))
        .toEqual([unlinkedTraceId]);
      expect((await read(ownerId, privateTraceId, orgScope)).links).toEqual([]);
      expect((await read(memberId, sharedTraceId, orgScope)).links.map((link) => link.id))
        .toEqual([sharedLinkId]);
      expect((await read(memberId, sharedTraceId, {
        ...orgScope, projectId: `other-${projectId}`
      })).links).toEqual([]);

      await prisma.aclRule.create({ data: {
        id: `acl-${suffix}`, tenantId, resourceType: "event", resourceId: sharedEventId,
        subjectType: "principal", subjectId: memberId, effect: "deny"
      } });
      expect((await read(memberId, sharedTraceId, orgScope)).links).toEqual([]);
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLink.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);

  it("pages through every link of a trace without repeats", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `evidence-paging-${suffix}`;
    const actorId = `actor-${suffix}`;
    const traceId = `trace-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const linkIds = Array.from({ length: 55 }, (_, i) => `link-${String(i).padStart(2, "0")}-${suffix}`);
    const read = async (input: Record<string, unknown>) => {
      const now = Math.floor(Date.now() / 1000);
      const result = await dispatchToolCall({
        tool: "brain_evidence_trace", input: { tenantId, traceId, scope, ...input }
      }, undefined, { claims: {
        sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `evidence-${randomUUID()}`
      } });
      return EvidenceTraceOutputSchema.parse(result.output);
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "Evidence paging fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });

    try {
      await prisma.eventLog.createMany({ data: linkIds.map((id) => ({
        id: `event-${id}`, tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "fact.updated", actorId, idempotencyKey: `event-${id}`
      })) });
      await prisma.eventLink.createMany({ data: linkIds.map((id) => ({
        id, tenantId, eventId: `event-${id}`, linkType: "supports", targetRef: `trace://${traceId}`
      })) });

      const first = await read({});
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      const second = await read({ cursor: first.nextCursor });
      expect(second.hasMore).toBe(false);
      expect(second.nextCursor).toBeNull();
      const now = Math.floor(Date.now() / 1000);
      const viaMcp = await handleMcpRequest({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call",
        params: { name: "brain_evidence_trace", arguments: { tenantId, traceId, scope, cursor: first.nextCursor } } }, {
        sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `evidence-${randomUUID()}`
      }) as { structuredContent: unknown };
      expect(EvidenceTraceOutputSchema.parse(viaMcp.structuredContent).links.map((link) => link.id))
        .toEqual(second.links.map((link) => link.id));

      const seen = [...first.links, ...second.links];
      expect(seen.map((link) => link.id)).toHaveLength(linkIds.length);
      expect(new Set(seen.map((link) => link.id))).toEqual(new Set(linkIds));
      expect(new Set(seen.map((link) => link.source))).toEqual(new Set(linkIds.map((id) => `event://event-${id}`)));

      const denied = linkIds[0];
      await prisma.aclRule.create({ data: {
        id: `acl-${suffix}`, tenantId, resourceType: "event", resourceId: `event-${denied}`,
        subjectType: "principal", subjectId: actorId, effect: "deny"
      } });
      await expect(read({ cursor: denied })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      await expect(read({ cursor: `missing-${suffix}` })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLink.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);

  it("advertises the trace tool with its paging cursor", async () => {
    const now = Math.floor(Date.now() / 1000);
    const listed = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      sub: "evidence-agent", tenant_id: "evidence-tenant", roles: ["owner"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: randomUUID()
    }) as { tools: Array<{ name: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } }> };
    const tool = listed.tools.find((item) => item.name === "brain_evidence_trace");
    expect(tool?.inputSchema.required).toContain("traceId");
    expect(tool?.inputSchema.properties.cursor).toMatchObject({ type: "string" });
  });
});
