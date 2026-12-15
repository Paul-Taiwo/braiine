import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { resolveEntitlement } from "./entitlements.js";
import { recordRetrieval, getCreditsUsed, currentPeriodStart } from "./metering.js";

const tenantIds: string[] = [];
const userIds: string[] = [];

function futureDate(days: number): Date {
  return new Date(Date.now() + days * 86_400_000);
}

async function makeTenant(opts: { isPersonal: boolean; trialEndsAt?: Date | null }): Promise<string> {
  const id = randomUUID();
  tenantIds.push(id);
  await prisma.tenant.create({
    data: { id, name: `t-${id.slice(0, 8)}`, isPersonal: opts.isPersonal, trialEndsAt: opts.trialEndsAt ?? null }
  });
  return id;
}

async function makeUser(): Promise<string> {
  const u = await prisma.user.create({ data: { email: `${randomUUID()}@test.local` } });
  userIds.push(u.id);
  return u.id;
}

async function makeSubscription(tenantId: string, opts: { variantId: string; status: string; currentPeriodEnd: Date | null }): Promise<void> {
  await prisma.subscription.create({
    data: {
      tenantId,
      lsSubscriptionId: `ls_${randomUUID().slice(0, 12)}`,
      lsCustomerId: "cust_test",
      productId: "prod_test",
      variantId: opts.variantId,
      status: opts.status,
      currentPeriodEnd: opts.currentPeriodEnd
    }
  });
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }
  });
}, 30_000);

afterAll(async () => {
  await prisma.usageRecord.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.subscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("metering", () => {
  it("increments and reads the monthly usage record", async () => {
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(10) });
    await recordRetrieval(tenantId);
    await recordRetrieval(tenantId);
    expect(await getCreditsUsed(tenantId)).toBe(2);
    const rec = await prisma.usageRecord.findUnique({
      where: { tenantId_periodStart: { tenantId, periodStart: currentPeriodStart() } }
    });
    expect(rec?.operationCount).toBe(2);
  });
});

describe("resolveEntitlement", () => {
  it("active trial → trial status with team-level credits", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(5) });
    const ent = await resolveEntitlement({ tenantId, userId });
    expect(ent.status).toBe("trial");
    expect(ent.creditLimit).toBe(100_000);
    expect(ent.billingTenantId).toBe(tenantId);
  });

  it("expired trial, no sub, no covering org → dormant with zero credits", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(-1) });
    const ent = await resolveEntitlement({ tenantId, userId });
    expect(ent.status).toBe("dormant");
    expect(ent.creditLimit).toBe(0);
    expect(ent.exhausted).toBe(true);
  });

  it("live subscription on the tenant → active with tier limits", async () => {
    process.env.LEMONSQUEEZY_VARIANT_BASE_MONTHLY = "9001";
    try {
      const userId = await makeUser();
      const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(-1) });
      await makeSubscription(tenantId, { variantId: "9001", status: "active", currentPeriodEnd: futureDate(30) });
      const ent = await resolveEntitlement({ tenantId, userId });
      expect(ent.status).toBe("active");
      expect(ent.tier).toBe("base");
      expect(ent.creditLimit).toBe(10_000);
    } finally {
      delete process.env.LEMONSQUEEZY_VARIANT_BASE_MONTHLY;
    }
  });

  it("cancelled subscription stays live until period end", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(-1) });
    await makeSubscription(tenantId, { variantId: "unmapped", status: "cancelled", currentPeriodEnd: futureDate(10) });
    const ent = await resolveEntitlement({ tenantId, userId });
    expect(ent.status).toBe("active");
  });

  it("expired subscription with past period end → dormant", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(-30) });
    await makeSubscription(tenantId, { variantId: "unmapped", status: "expired", currentPeriodEnd: futureDate(-5) });
    const ent = await resolveEntitlement({ tenantId, userId });
    expect(ent.status).toBe("dormant");
  });

  it("personal tenant covered by an org with a live team sub → metered against the org", async () => {
    process.env.LEMONSQUEEZY_VARIANT_TEAM_MONTHLY = "9002";
    try {
      const userId = await makeUser();
      const personal = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(-1) });
      const org = await makeTenant({ isPersonal: false, trialEndsAt: futureDate(-1) });
      await prisma.userTenantMembership.create({ data: { userId, tenantId: org, role: "member" } });
      await makeSubscription(org, { variantId: "9002", status: "active", currentPeriodEnd: futureDate(30) });
      const ent = await resolveEntitlement({ tenantId: personal, userId });
      expect(ent.status).toBe("active");
      expect(ent.tier).toBe("team");
      expect(ent.billingTenantId).toBe(org);
      expect(ent.creditLimit).toBe(100_000);
    } finally {
      delete process.env.LEMONSQUEEZY_VARIANT_TEAM_MONTHLY;
    }
  });

  it("warn and exhausted flags derive from pooled usage", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true, trialEndsAt: futureDate(5) });
    const periodStart = currentPeriodStart();
    const periodEnd = new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 1);
    await prisma.usageRecord.create({
      data: { tenantId, periodStart, periodEnd, operationCount: 80_000 }
    });
    const ent = await resolveEntitlement({ tenantId, userId });
    expect(ent.warn).toBe(true);
    expect(ent.exhausted).toBe(false);
  });
});

describe("resolveEntitlement — missing tenant", () => {
  it("nonexistent tenant behaves as an implicit fresh trial (retrieval-before-first-write)", async () => {
    const ent = await resolveEntitlement({ tenantId: `never-created-${randomUUID().slice(0, 8)}`, userId: "u1" });
    expect(ent.status).toBe("trial");
    expect(ent.exhausted).toBe(false);
    expect(ent.creditLimit).toBe(100_000);
  });
});
