import { afterEach, describe, expect, it } from "vitest";
import { PLAN_LIMITS, TRIAL_DAYS, tierForVariant, trialEndDate, configuredVariantIds } from "./plans.js";

const VARIANT_ENV_KEYS = [
  "LEMONSQUEEZY_VARIANT_BASE_MONTHLY",
  "LEMONSQUEEZY_VARIANT_BASE_ANNUAL",
  "LEMONSQUEEZY_VARIANT_TEAM_MONTHLY",
  "LEMONSQUEEZY_VARIANT_TEAM_ANNUAL"
] as const;

afterEach(() => {
  for (const k of VARIANT_ENV_KEYS) delete process.env[k];
});

describe("plan config", () => {
  it("encodes the ratified limits", () => {
    expect(PLAN_LIMITS.base).toEqual({ monthlyCredits: 10_000, maxSeats: 1, sourceRoots: 3 });
    expect(PLAN_LIMITS.team).toEqual({ monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 });
    expect(PLAN_LIMITS.trial).toEqual({ monthlyCredits: 100_000, maxSeats: 10, sourceRoots: 10 });
    expect(TRIAL_DAYS).toBe(14);
  });

  it("maps configured variant ids to tiers", () => {
    process.env.LEMONSQUEEZY_VARIANT_BASE_MONTHLY = "111";
    process.env.LEMONSQUEEZY_VARIANT_BASE_ANNUAL = "112";
    process.env.LEMONSQUEEZY_VARIANT_TEAM_MONTHLY = "221";
    process.env.LEMONSQUEEZY_VARIANT_TEAM_ANNUAL = "222";
    expect(tierForVariant("111")).toBe("base");
    expect(tierForVariant("112")).toBe("base");
    expect(tierForVariant("221")).toBe("team");
    expect(tierForVariant("222")).toBe("team");
    expect(tierForVariant("999")).toBeNull();
    expect(tierForVariant(null)).toBeNull();
    expect(configuredVariantIds().sort()).toEqual(["111", "112", "221", "222"]);
  });

  it("computes trial end 14 days out", () => {
    const from = new Date("2026-07-08T00:00:00Z");
    expect(trialEndDate(from).toISOString()).toBe("2026-07-22T00:00:00.000Z");
  });
});

describe("enforcementEnabled", () => {
  it("defaults off and requires BILLING_ENFORCEMENT=true", async () => {
    const { enforcementEnabled } = await import("./plans.js");
    delete process.env.BILLING_ENFORCEMENT;
    expect(enforcementEnabled()).toBe(false);
    process.env.BILLING_ENFORCEMENT = "false";
    expect(enforcementEnabled()).toBe(false);
    process.env.BILLING_ENFORCEMENT = "true";
    expect(enforcementEnabled()).toBe(true);
    delete process.env.BILLING_ENFORCEMENT;
  });
});
