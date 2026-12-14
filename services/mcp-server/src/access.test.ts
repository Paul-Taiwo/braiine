import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma, upsertFact } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";
import { clearAccessCache } from "./access.js";
import { clearEntitlementCache } from "./credits.js";

function claimsFor(sub: string, tenantId: string, personalTenantId: string) {
  return {
    sub,
    tenant_id: tenantId,
    personal_tenant_id: personalTenantId,
    roles: ["owner"],
    scopes: ["brain.read", "brain.write"],
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    jti: `jti-access-${Date.now()}-${Math.random().toString(36).slice(2)}`
  };
}

async function makeTenant(id: string, isPersonal: boolean): Promise<void> {
  await prisma.tenant.create({
    data: { id, name: id, isPersonal, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) }
  });
}

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("org trickle-down reads", () => {
  it("member searching from their personal workspace finds org facts; non-member does not", async () => {
    clearAccessCache();
    clearEntitlementCache();
    const suffix = randomUUID().slice(0, 8);
    const org = `org-${suffix}`;
    const personalA = `pa-${suffix}`;
    const personalB = `pb-${suffix}`;
    const memberId = randomUUID();
    const strangerId = randomUUID();

    await makeTenant(org, false);
    await makeTenant(personalA, true);
    await makeTenant(personalB, true);
    await prisma.user.create({ data: { id: memberId, email: `${memberId}@test.local` } });
    await prisma.user.create({ data: { id: strangerId, email: `${strangerId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: memberId, tenantId: org, role: "member" } });

    const secret = `zanzibar-flux-${suffix}`;
    await upsertFact({
      id: `fact_${suffix}`,
      tenantId: org,
      key: "org.secret.project",
      valueJson: { value: `The codename is ${secret}` },
      confidence: 0.9,
      scope: { scopeType: "org", scopeId: "system" }
    });

    const memberResult = await dispatchToolCall(
      {
        tool: "brain_search",
        input: { tenantId: personalA, actorId: memberId, query: secret, scope: { channels: [] }, limit: 10 }
      },
      undefined,
      { claims: claimsFor(memberId, personalA, personalA) }
    );
    const memberHits = (memberResult.output as { hits: Array<{ text: string }> }).hits;
    expect(memberHits.some((h) => h.text.includes(secret))).toBe(true);

    const strangerResult = await dispatchToolCall(
      {
        tool: "brain_search",
        input: { tenantId: personalB, actorId: strangerId, query: secret, scope: { channels: [] }, limit: 10 }
      },
      undefined,
      { claims: claimsFor(strangerId, personalB, personalB) }
    );
    const strangerHits = (strangerResult.output as { hits: Array<{ text: string }> }).hits;
    expect(strangerHits.some((h) => h.text.includes(secret))).toBe(false);
  }, 30_000);

  it("member may explicitly target a member org; stranger gets TENANT_MISMATCH", async () => {
    clearAccessCache();
    clearEntitlementCache();
    const suffix = randomUUID().slice(0, 8);
    const org = `orgt-${suffix}`;
    const personal = `pt-${suffix}`;
    const memberId = randomUUID();
    const strangerId = randomUUID();

    await makeTenant(org, false);
    await makeTenant(personal, true);
    await prisma.user.create({ data: { id: memberId, email: `${memberId}@test.local` } });
    await prisma.user.create({ data: { id: strangerId, email: `${strangerId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: memberId, tenantId: org, role: "member" } });

    const memberResult = await dispatchToolCall(
      {
        tool: "brain_search",
        input: { tenantId: org, actorId: memberId, query: "anything", scope: { channels: [] }, limit: 5 }
      },
      undefined,
      { claims: claimsFor(memberId, personal, personal) }
    );
    expect(memberResult.tool).toBe("brain_search");

    await expect(
      dispatchToolCall(
        {
          tool: "brain_search",
          input: { tenantId: org, actorId: strangerId, query: "anything", scope: { channels: [] }, limit: 5 }
        },
        undefined,
        { claims: claimsFor(strangerId, personal, personal) }
      )
    ).rejects.toMatchObject({ code: "TENANT_MISMATCH" });
  }, 30_000);
});
