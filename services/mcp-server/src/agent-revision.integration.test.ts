import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { handleMcpRequest } from "./mcp-server.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("agent revision workflow through MCP", () => {
  it("advertises revision commands and tells agents how to use handoff revisions", async () => {
    const claims = { sub: "schema-agent", tenant_id: "schema-tenant", roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: 1, exp: 4_102_444_800, jti: randomUUID() };
    const listed = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, claims) as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> }; description: string }>;
    };
    for (const name of ["brain_upsert_fact", "brain_record_decision"]) {
      const tool = listed.tools.find((item) => item.name === name);
      expect(tool?.inputSchema.properties.expectedRevision).toMatchObject({ type: "integer", minimum: 0 });
      expect(tool?.inputSchema.properties.operationId).toMatchObject({ type: "string" });
      expect(tool?.description).toContain("expectedRevision");
    }
    const initialized = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "initialize" }, claims) as {
      instructions: string;
    };
    expect(initialized.instructions).toContain("expectedRevision");
    expect(initialized.instructions).toContain("brain_handoff_state");
  });

  it("returns fact and decision revisions in reads and accepts typed updates", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `agent-revision-${suffix}`;
    const actorId = `actor-${suffix}`;
    const factId = `fact-${suffix}`;
    const decisionId = `decision-${suffix}`;
    const scope = { scopeType: "individual", scopeId: actorId };
    const claims = { sub: actorId, tenant_id: tenantId, personal_tenant_id: tenantId,
      roles: ["owner"], scopes: ["brain.read", "brain.write"],
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, jti: randomUUID() };
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await handleMcpRequest({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call",
        params: { name, arguments: { tenantId, scope, ...args } } }, claims) as {
        structuredContent: Record<string, unknown>;
      };
      return result.structuredContent;
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "Agent revision fixture" } });
    await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: actorId, tenantId, role: "owner" } });
    try {
      const fact = { id: factId, key: `revision.provider.${suffix}`, valueJson: { value: "Alpha" } };
      const decision = { id: decisionId, title: `Revision choice ${suffix}`, rationale: "Alpha fits", status: "accepted" };
      await call("brain_upsert_fact", fact);
      await call("brain_record_decision", decision);

      const handoff = await call("brain_handoff_state", {});
      expect((handoff.keyFacts as Array<Record<string, unknown>>).find((row) => row.id === factId)?.revision).toBe(1);
      expect((handoff.recentDecisions as Array<Record<string, unknown>>).find((row) => row.id === decisionId)?.revision).toBe(1);

      for (const [query, type, id] of [
        [fact.key, "fact", factId], [decision.title, "decision", decisionId]
      ]) {
        const search = await call("brain_search", { query });
        expect((search.hits as Array<Record<string, unknown>>).find((row) => row.type === type && row.id === id)?.revision).toBe(1);
      }

      const factHistory = await call("brain_fact_history", { factKey: fact.key });
      expect((factHistory.history as Array<Record<string, unknown>>)[0]?.revision).toBe(1);
      const decisionHistory = await call("brain_decision_history", { decisionId });
      expect((decisionHistory.history as Array<Record<string, unknown>>)[0]?.revision).toBe(1);

      await expect(call("brain_upsert_fact", { ...fact, valueJson: { value: "Beta" }, expectedRevision: "1" }))
        .rejects.toThrow("expectedRevision: expected integer");
      await expect(call("brain_record_decision", { ...decision, rationale: "Beta fits", expectedRevision: "1" }))
        .rejects.toThrow("expectedRevision: expected integer");
      await expect(call("brain_upsert_fact", { ...fact, valueJson: { value: "Beta" } }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await expect(call("brain_record_decision", { ...decision, rationale: "Beta fits" }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      expect(await call("brain_upsert_fact", { ...fact, valueJson: { value: "Beta" }, expectedRevision: 1,
        operationId: `fact-update-${suffix}` })).toMatchObject({ ok: true, revision: 2 });
      expect(await call("brain_record_decision", { ...decision, rationale: "Beta fits", expectedRevision: 1,
        operationId: `decision-update-${suffix}` })).toMatchObject({ ok: true, revision: 2 });
      await expect(call("brain_upsert_fact", { ...fact, valueJson: { value: "Gamma" }, expectedRevision: "2" }))
        .rejects.toThrow("expectedRevision: expected integer");
      const updatedHandoff = await call("brain_handoff_state", {});
      expect((updatedHandoff.keyFacts as Array<Record<string, unknown>>).find((row) => row.id === factId)?.revision).toBe(2);
      expect((updatedHandoff.recentDecisions as Array<Record<string, unknown>>).find((row) => row.id === decisionId)?.revision).toBe(2);
      expect(((await call("brain_fact_history", { factKey: fact.key })).history as Array<Record<string, unknown>>)[0]?.revision).toBe(2);
      expect(((await call("brain_decision_history", { decisionId })).history as Array<Record<string, unknown>>)[0]?.revision).toBe(2);
      for (const [query, type, id] of [
        [fact.key, "fact", factId], [decision.title, "decision", decisionId]
      ]) {
        const search = await call("brain_search", { query });
        expect((search.hits as Array<Record<string, unknown>>).find((row) => row.type === type && row.id === id)?.revision).toBe(2);
      }
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: actorId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
