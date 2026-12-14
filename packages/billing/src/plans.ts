export const TRIAL_DAYS = 14;
export const WARN_RATIO = 0.8;
export const DEGRADED_HIT_LIMIT = 3;

export const RETRIEVAL_TOOL_NAMES = [
  "brain_search",
  "brain_resume_state",
  "brain_context_packet",
  "brain_graph_search"
] as const;

export type PaidTier = "base" | "team";
export type EntitlementStatus = "trial" | "active" | "dormant";

export interface PlanLimits {
  monthlyCredits: number;
  maxSeats: number;
  sourceRoots: number;
}

export const PLAN_LIMITS: Record<PaidTier | "trial", PlanLimits> = {
  base: { monthlyCredits: 10_000, maxSeats: 1, sourceRoots: 3 },
  team: { monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 },
  trial: { monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 }
};

const VARIANT_ENV: Record<string, PaidTier> = {
  LEMONSQUEEZY_VARIANT_BASE_MONTHLY: "base",
  LEMONSQUEEZY_VARIANT_BASE_ANNUAL: "base",
  LEMONSQUEEZY_VARIANT_TEAM_MONTHLY: "team",
  LEMONSQUEEZY_VARIANT_TEAM_ANNUAL: "team"
};

export function tierForVariant(variantId: string | null | undefined): PaidTier | null {
  if (!variantId) return null;
  for (const [envKey, tier] of Object.entries(VARIANT_ENV)) {
    if (process.env[envKey] && process.env[envKey] === variantId) return tier;
  }
  return null;
}

export function configuredVariantIds(): string[] {
  return Object.keys(VARIANT_ENV)
    .map((k) => process.env[k])
    .filter((v): v is string => Boolean(v));
}

// Kill-switch: enforcement (dormant rejection, degraded results) stays off
// until LemonSqueezy is live; metering runs regardless.
export function enforcementEnabled(): boolean {
  return process.env.BILLING_ENFORCEMENT === "true";
}

export function trialEndDate(from: Date = new Date()): Date {
  return new Date(from.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
}
