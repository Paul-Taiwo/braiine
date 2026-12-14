export type SettingsSubscriptionDto = {
  plan: string | null;
  status: string | null;
  usage: { current: number; limit: number | null } | null;
  currentPeriodEnd: string | null;
  nextBillingDate: string | null;
};
