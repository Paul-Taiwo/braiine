import { describe, expect, it } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";

// Unit tests for webhook signature verification logic.
// These replicate the BillingService.verifyWebhookSignature algorithm
// without requiring NestJS DI or a database connection.

const WEBHOOK_SECRET = "test-webhook-secret-256";

function verifyWebhookSignature(rawBody: string, signature: string, secret: string): boolean {
  const hmac = createHmac("sha256", secret).update(rawBody).digest("hex");
  if (hmac.length !== signature.length) return false;
  return timingSafeEqual(Buffer.from(hmac), Buffer.from(signature));
}

describe("billing webhook signature", () => {
  it("accepts a valid HMAC-SHA256 signature", () => {
    const body = JSON.stringify({ meta: { event_name: "subscription_created" } });
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    expect(verifyWebhookSignature(body, sig, WEBHOOK_SECRET)).toBe(true);
  });

  it("rejects an invalid signature", () => {
    const body = JSON.stringify({ data: {} });
    expect(verifyWebhookSignature(body, "bad-signature", WEBHOOK_SECRET)).toBe(false);
  });

  it("rejects a tampered body", () => {
    const body = JSON.stringify({ data: { id: "1" } });
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    const tampered = JSON.stringify({ data: { id: "2" } });
    expect(verifyWebhookSignature(tampered, sig, WEBHOOK_SECRET)).toBe(false);
  });

  it("rejects signature with wrong secret", () => {
    const body = JSON.stringify({ data: {} });
    const sig = createHmac("sha256", "wrong-secret").update(body).digest("hex");
    expect(verifyWebhookSignature(body, sig, WEBHOOK_SECRET)).toBe(false);
  });

  it("rejects empty signature", () => {
    const body = JSON.stringify({ data: {} });
    expect(verifyWebhookSignature(body, "", WEBHOOK_SECRET)).toBe(false);
  });

  it("handles length mismatch without timing leak", () => {
    const body = JSON.stringify({ data: {} });
    expect(verifyWebhookSignature(body, "short", WEBHOOK_SECRET)).toBe(false);
  });
});

// ── DB-backed service tests (pricing v2) ────────────────────────────────────

import { afterAll, beforeAll } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { BillingService } from "./billing.service.js";

const service = new BillingService({ client: prisma } as never);
const tenantIds: string[] = [];
const userIds: string[] = [];

function futureDate(days: number): Date {
  return new Date(Date.now() + days * 86_400_000);
}

async function makeTenant(opts: { trialEndsAt?: Date | null } = {}): Promise<string> {
  const id = randomUUID();
  tenantIds.push(id);
  await prisma.tenant.create({
    data: { id, name: `bill-${id.slice(0, 8)}`, isPersonal: true, trialEndsAt: opts.trialEndsAt ?? null }
  });
  return id;
}

async function makeUser(): Promise<string> {
  const u = await prisma.user.create({ data: { email: `${randomUUID()}@test.local` } });
  userIds.push(u.id);
  return u.id;
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }
  });
});

afterAll(async () => {
  await prisma.usageRecord.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.subscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("handleWebhook (pricing v2)", () => {
  it("subscription_created syncs Tenant.plan to the variant tier", async () => {
    process.env.LEMONSQUEEZY_VARIANT_TEAM_MONTHLY = "7001";
    try {
      const tenantId = await makeTenant();
      await service.handleWebhook("subscription_created", {
        id: `sub-${randomUUID().slice(0, 8)}`,
        attributes: {
          customer_id: "c1",
          product_id: "p1",
          variant_id: "7001",
          status: "active",
          renews_at: futureDate(30).toISOString()
        },
        meta: { custom_data: { tenant_id: tenantId } }
      });
      const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
      expect(tenant?.plan).toBe("team");
    } finally {
      delete process.env.LEMONSQUEEZY_VARIANT_TEAM_MONTHLY;
    }
  });

  it("subscription_expired marks the subscription expired and resets Tenant.plan", async () => {
    const tenantId = await makeTenant();
    await prisma.subscription.create({
      data: {
        tenantId,
        lsSubscriptionId: `ls-${randomUUID().slice(0, 8)}`,
        lsCustomerId: "c1",
        productId: "p1",
        variantId: "v1",
        status: "active",
        currentPeriodEnd: futureDate(-1)
      }
    });
    await prisma.tenant.update({ where: { id: tenantId }, data: { plan: "base" } });

    await service.handleWebhook("subscription_expired", {
      id: "sub_x",
      attributes: {},
      meta: { custom_data: { tenant_id: tenantId } }
    });

    const sub = await prisma.subscription.findUnique({ where: { tenantId } });
    expect(sub?.status).toBe("expired");
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    expect(tenant?.plan).toBe("free");
  });
});

describe("createCheckoutSession variant validation", () => {
  it("rejects a variantId that is not configured", async () => {
    process.env.LEMONSQUEEZY_STORE_ID = "store1";
    process.env.LEMONSQUEEZY_API_KEY = "key1";
    try {
      await expect(service.createCheckoutSession("t-any", "999999")).rejects.toThrow(/variant/i);
    } finally {
      delete process.env.LEMONSQUEEZY_STORE_ID;
      delete process.env.LEMONSQUEEZY_API_KEY;
    }
  });
});

describe("getPlan (tier-aware)", () => {
  it("reports trial tier with team-level limit during trial", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ trialEndsAt: futureDate(5) });
    const plan = await service.getPlan(tenantId, userId);
    expect(plan.plan).toBe("trial");
    expect(plan.status).toBe("trial");
    expect(plan.usage.limit).toBe(100_000);
    expect(plan.trialEndsAt).not.toBeNull();
  });

  it("reports dormant with plan none after trial expiry", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ trialEndsAt: futureDate(-1) });
    const plan = await service.getPlan(tenantId, userId);
    expect(plan.plan).toBe("none");
    expect(plan.status).toBe("dormant");
    expect(plan.usage.limit).toBe(0);
  });
});
