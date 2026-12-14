import { prisma } from "@one-brain/db";
import {
  PLAN_LIMITS,
  WARN_RATIO,
  tierForVariant,
  type EntitlementStatus,
  type PaidTier
} from "./plans.js";
import { getCreditsUsed } from "./metering.js";

export interface Entitlement {
  status: EntitlementStatus;
  tier: PaidTier | "trial" | null;
  billingTenantId: string;
  creditLimit: number;
  creditsUsed: number;
  warn: boolean;
  exhausted: boolean;
  trialEndsAt: Date | null;
}

interface SubscriptionRow {
  variantId: string | null;
  status: string;
  currentPeriodEnd: Date | null;
}

function isLive(sub: SubscriptionRow | null | undefined, now: Date): boolean {
  if (!sub) return false;
  if (sub.status === "active" || sub.status === "past_due" || sub.status === "on_trial") return true;
  // A cancelled subscription is paid up until the period it covers ends.
  if (sub.status === "cancelled" && sub.currentPeriodEnd && sub.currentPeriodEnd > now) return true;
  return false;
}

export async function resolveEntitlement(args: {
  tenantId: string;
  userId: string;
  now?: Date;
}): Promise<Entitlement> {
  const now = args.now ?? new Date();

  const tenant = await prisma.tenant.findUnique({
    where: { id: args.tenantId },
    select: { isPersonal: true, trialEndsAt: true, subscription: true }
  });
  if (!tenant) {
    // Tenant row doesn't exist yet — a brand-new workspace can retrieve before
    // its first write creates the row (ensureTenant runs on the write path).
    // Treat it as an implicit fresh trial; the row it eventually gets will
    // carry a real trialEndsAt.
    return {
      status: "trial",
      tier: "trial",
      billingTenantId: args.tenantId,
      creditLimit: PLAN_LIMITS.trial.monthlyCredits,
      creditsUsed: 0,
      warn: false,
      exhausted: false,
      trialEndsAt: null
    };
  }

  let status: EntitlementStatus = "dormant";
  let tier: PaidTier | "trial" | null = null;
  let billingTenantId = args.tenantId;

  if (isLive(tenant.subscription, now)) {
    status = "active";
    tier = tierForVariant(tenant.subscription?.variantId) ?? "base";
  } else if (tenant.isPersonal) {
    // A Team seat covers the member's personal brain — look for a covering org.
    const memberships = await prisma.userTenantMembership.findMany({
      where: { userId: args.userId, tenant: { isPersonal: false } },
      select: { tenantId: true, tenant: { select: { subscription: true } } }
    });
    const covering = memberships.find(
      (m) => isLive(m.tenant.subscription, now) && tierForVariant(m.tenant.subscription?.variantId) === "team"
    );
    if (covering) {
      status = "active";
      tier = "team";
      billingTenantId = covering.tenantId;
    }
  }

  if (status === "dormant" && tenant.trialEndsAt && tenant.trialEndsAt > now) {
    status = "trial";
    tier = "trial";
  }

  const creditLimit = tier ? PLAN_LIMITS[tier].monthlyCredits : 0;
  const creditsUsed = status === "dormant" ? 0 : await getCreditsUsed(billingTenantId, now);

  return {
    status,
    tier,
    billingTenantId,
    creditLimit,
    creditsUsed,
    warn: creditLimit > 0 && creditsUsed >= creditLimit * WARN_RATIO,
    exhausted: creditLimit === 0 || creditsUsed >= creditLimit,
    trialEndsAt: tenant.trialEndsAt
  };
}
