import { afterAll, describe, expect, it } from "vitest";

process.env.BILLING_ENFORCEMENT = "true";
afterAll(() => {
  delete process.env.BILLING_ENFORCEMENT;
});
import { applyCreditNotices, RETRIEVAL_TOOLS } from "./credits.js";
import type { Entitlement } from "@one-brain/billing";

function ent(partial: Partial<Entitlement>): Entitlement {
  return {
    status: "active",
    tier: "base",
    billingTenantId: "t1",
    creditLimit: 10_000,
    creditsUsed: 0,
    warn: false,
    exhausted: false,
    trialEndsAt: null,
    ...partial
  };
}

describe("RETRIEVAL_TOOLS", () => {
  it("contains exactly the four metered tools", () => {
    expect([...RETRIEVAL_TOOLS].sort()).toEqual([
      "brain_context_packet",
      "brain_graph_search",
      "brain_resume_state",
      "brain_search"
    ]);
  });
});

describe("applyCreditNotices", () => {
  it("passes output through untouched under 80%", () => {
    const output = { query: "q", hits: [1, 2, 3, 4, 5] };
    expect(applyCreditNotices("brain_search", output, ent({}))).toEqual(output);
  });

  it("attaches a warning notice at >=80%", () => {
    const output = { query: "q", hits: [1, 2, 3, 4, 5] };
    const result = applyCreditNotices("brain_search", output, ent({ warn: true, creditsUsed: 8_500 })) as Record<
      string,
      unknown
    >;
    expect(result.hits).toHaveLength(5);
    expect((result.notices as string[])[0]).toMatch(/credit/i);
    expect((result.notices as string[])[0]).toContain("85%");
  });

  it("caps hits and attaches upgrade notice when exhausted", () => {
    const output = { query: "q", hits: [1, 2, 3, 4, 5] };
    const result = applyCreditNotices(
      "brain_search",
      output,
      ent({ warn: true, exhausted: true, creditsUsed: 10_000 })
    ) as Record<string, unknown>;
    expect(result.hits).toHaveLength(3);
    expect((result.notices as string[])[0]).toMatch(/limit|upgrade/i);
  });

  it("never modifies non-retrieval tool output", () => {
    const output = { ok: true };
    expect(applyCreditNotices("brain_upsert_fact", output, ent({ exhausted: true }))).toEqual(output);
  });
});

// ── DB-backed dispatch tests ────────────────────────────────────────────────

import { beforeAll } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";
import { clearEntitlementCache } from "./credits.js";
import { ensureTestMembership } from "./test-membership.js";

function claimsFor(tenantId: string, sub: string) {
  return {
    sub,
    tenant_id: tenantId,
    personal_tenant_id: tenantId,
    roles: ["owner"],
    scopes: ["brain.read", "brain.write"],
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    jti: `jti-credits-${Date.now()}-${Math.random().toString(36).slice(2)}`
  };
}

describe("dispatch credit enforcement (DB)", () => {
  beforeAll(() => {
    const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
    execSync("bash scripts/migrate_up.sh", {
      cwd: rootDir,
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
      }
    });
  }, 30_000);

  it("dormant tenant: retrieval rejects with SUBSCRIPTION_REQUIRED, writes still succeed", async () => {
    clearEntitlementCache();
    const tenantId = `credits-dormant-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({
      data: { id: tenantId, name: tenantId, isPersonal: true, trialEndsAt: new Date(Date.now() - 86_400_000) }
    });
    const claims = claimsFor(tenantId, "user-dormant");
    await ensureTestMembership(claims);

    await expect(
      dispatchToolCall(
        {
          tool: "brain_search",
          input: { tenantId, actorId: "user-dormant", query: "anything", scope: { channels: [] }, limit: 5 }
        },
        undefined,
        { claims }
      )
    ).rejects.toMatchObject({ code: "SUBSCRIPTION_REQUIRED" });

    const write = await dispatchToolCall(
      {
        tool: "brain_upsert_fact",
        input: {
          id: `fact-dormant-${Date.now()}`,
          tenantId,
          actorId: "user-dormant",
          key: "dormant.write.allowed",
          valueJson: { value: "writes are never blocked" },
          confidence: 0.9,
          scope: { scopeType: "individual", scopeId: "user-dormant", channels: [] }
        }
      },
      undefined,
      { claims }
    );
    expect(write.tool).toBe("brain_upsert_fact");

    // Tenants stay behind like other suites' fixtures (unique ids avoid interference);
    // only usage records are cleaned so re-runs never see stale counts.
    await prisma.usageRecord.deleteMany({ where: { tenantId } });
  }, 30_000);

  it("trial tenant retrieval succeeds and meters one credit", async () => {
    clearEntitlementCache();
    const tenantId = `credits-trial-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({
      data: { id: tenantId, name: tenantId, isPersonal: true, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) }
    });
    const claims = claimsFor(tenantId, "user-trial");

    const result = await dispatchToolCall(
      {
        tool: "brain_search",
        input: { tenantId, actorId: "user-trial", query: "anything", scope: { channels: [] }, limit: 5 }
      },
      undefined,
      { claims }
    );
    expect(result.tool).toBe("brain_search");

    const periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const usage = await prisma.usageRecord.findUnique({
      where: { tenantId_periodStart: { tenantId, periodStart } }
    });
    expect(usage?.operationCount).toBe(1);

    // Tenants stay behind like other suites' fixtures (unique ids avoid interference);
    // only usage records are cleaned so re-runs never see stale counts.
    await prisma.usageRecord.deleteMany({ where: { tenantId } });
  }, 30_000);
});

describe("dispatch with enforcement off (BILLING_ENFORCEMENT unset)", () => {
  it("dormant tenant retrieval succeeds and still meters", async () => {
    delete process.env.BILLING_ENFORCEMENT;
    try {
      clearEntitlementCache();
      const tenantId = `credits-off-${randomUUID().slice(0, 8)}`;
      await prisma.tenant.create({
        data: { id: tenantId, name: tenantId, isPersonal: true, trialEndsAt: new Date(Date.now() - 86_400_000) }
      });
      const claims = claimsFor(tenantId, "user-off");

      const result = await dispatchToolCall(
        {
          tool: "brain_search",
          input: { tenantId, actorId: "user-off", query: "anything", scope: { channels: [] }, limit: 5 }
        },
        undefined,
        { claims }
      );
      expect(result.tool).toBe("brain_search");
      expect((result.output as Record<string, unknown>).notices).toBeUndefined();

      const periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      const usage = await prisma.usageRecord.findUnique({
        where: { tenantId_periodStart: { tenantId, periodStart } }
      });
      expect(usage?.operationCount).toBe(1);

      await prisma.usageRecord.deleteMany({ where: { tenantId } });
    } finally {
      process.env.BILLING_ENFORCEMENT = "true";
    }
  }, 30_000);
});
