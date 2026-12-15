import { beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import { upsertFact } from "@one-brain/continuity-writes/test-fixtures";
import { dispatchToolCall } from "./index.js";
import { accessibleTenantIds, bindHttpAccess } from "./access.js";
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
}, 30_000);

describe("org trickle-down reads", () => {
  it("reuses the HTTP request membership snapshot across repeated access checks", async () => {
    const claims = claimsFor(`missing-${randomUUID()}`, `org-${randomUUID()}`, `personal-${randomUUID()}`);
    const lookup = vi.fn();
    const db = { userTenantMembership: { findMany: lookup }, user: { findUnique: lookup } } as never;
    bindHttpAccess(claims, [{ tenantId: claims.tenant_id, role: "member", isPersonal: false },
      { tenantId: claims.personal_tenant_id, role: "owner", isPersonal: true }]);
    expect(await accessibleTenantIds(claims, db)).toEqual([claims.tenant_id, claims.personal_tenant_id]);
    expect(await accessibleTenantIds(claims, db)).toEqual([claims.tenant_id, claims.personal_tenant_id]);
    expect(lookup).not.toHaveBeenCalled();
  });
  it("allows a trusted local stdio actor without a web User row", async () => {
    const claims = claimsFor(`local-agent-${randomUUID()}`, `local-tenant-${randomUUID()}`,
      `local-personal-${randomUUID()}`);
    expect(await accessibleTenantIds(claims)).toEqual([claims.tenant_id, claims.personal_tenant_id]);
  });
  it("revokes org search immediately after membership removal even with a stale tenant claim", async () => {
    clearEntitlementCache();
    const suffix = randomUUID().slice(0, 8);
    const org = `revoked-org-${suffix}`;
    const personal = `revoked-personal-${suffix}`;
    const userId = randomUUID();
    const secret = `revoked-continuity-${suffix}`;
    await makeTenant(org, false);
    await makeTenant(personal, true);
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.createMany({ data: [
      { userId, tenantId: org, role: "member" },
      { userId, tenantId: personal, role: "owner" }
    ] });
    await upsertFact({
      id: `revoked-fact-${suffix}`, tenantId: org, key: "revoked.secret",
      valueJson: { value: secret }, scope: { scopeType: "org", scopeId: org }
    });
    const claims = claimsFor(userId, org, personal);
    const search = (tenantId: string) => dispatchToolCall({
      tool: "brain_search",
      input: { tenantId, actorId: userId, query: secret, scope: { channels: [] }, limit: 10 }
    }, undefined, { claims });
    expect(((await search(personal)).output as { hits: Array<{ text: string }> }).hits.some((hit) => hit.text.includes(secret))).toBe(true);

    await prisma.userTenantMembership.delete({ where: { userId_tenantId: { userId, tenantId: org } } });
    await expect(search(org)).rejects.toMatchObject({ code: "TENANT_MISMATCH" });
    await expect(search(personal)).rejects.toMatchObject({ code: "TENANT_MISMATCH" });
  }, 30_000);

  it("uses the current org role and ignores an unowned personal tenant claim", async () => {
    clearEntitlementCache();
    const suffix = randomUUID().slice(0, 8);
    const org = `role-org-${suffix}`;
    const ownPersonal = `own-personal-${suffix}`;
    const foreignPersonal = `foreign-personal-${suffix}`;
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const foreignSecret = `foreign-private-${suffix}`;
    await makeTenant(org, false);
    await makeTenant(ownPersonal, true);
    await makeTenant(foreignPersonal, true);
    await prisma.user.createMany({ data: [
      { id: userId, email: `${userId}@test.local` },
      { id: otherUserId, email: `${otherUserId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId, tenantId: org, role: "owner" },
      { userId, tenantId: ownPersonal, role: "owner" },
      { userId: otherUserId, tenantId: foreignPersonal, role: "owner" }
    ] });
    await upsertFact({
      id: `foreign-fact-${suffix}`, tenantId: foreignPersonal,
      key: "private.secret", valueJson: { value: foreignSecret },
      scope: { scopeType: "individual", scopeId: otherUserId }
    });
    const claims = claimsFor(userId, org, foreignPersonal);
    const search = await dispatchToolCall({
      tool: "brain_search",
      input: { tenantId: org, actorId: userId, query: foreignSecret, scope: { channels: [] }, limit: 10 }
    }, undefined, { claims });
    expect(((search.output as { hits: Array<{ text: string }> }).hits).some((hit) => hit.text.includes(foreignSecret))).toBe(false);

    await prisma.userTenantMembership.update({
      where: { userId_tenantId: { userId, tenantId: org } },
      data: { role: "member" }
    });
    await expect(dispatchToolCall({
      tool: "brain_upsert_fact",
      input: {
        tenantId: org, id: `downgraded-fact-${suffix}`, actorId: userId,
        key: "should.not.write", valueJson: { value: "blocked" },
        scope: { scopeType: "org", scopeId: org }
      }
    }, undefined, { claims })).rejects.toMatchObject({ code: "INSUFFICIENT_PERMISSIONS" });
    expect(await prisma.fact.count({ where: { tenantId: org, id: `downgraded-fact-${suffix}` } })).toBe(0);
  }, 30_000);

  it("member searching from their personal workspace finds org facts; non-member does not", async () => {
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
    await prisma.userTenantMembership.createMany({ data: [
      { userId: memberId, tenantId: personalA, role: "owner" },
      { userId: strangerId, tenantId: personalB, role: "owner" }
    ] });

    const secret = `zanzibar-flux-${suffix}`;
    await upsertFact({
      id: `fact_${suffix}`,
      tenantId: org,
      key: "org.secret.project",
      valueJson: { value: `The codename is ${secret}` },
      confidence: 0.9,
      scope: { scopeType: "org", scopeId: org }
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
    await prisma.userTenantMembership.createMany({ data: [
      { userId: memberId, tenantId: personal, role: "owner" },
      { userId: strangerId, tenantId: personal, role: "owner" }
    ] });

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
