// Flip-day reset: every unsubscribed tenant gets a fresh 14-day trial clock.
// Run once right before setting BILLING_ENFORCEMENT=true:
//   DATABASE_URL=<railway-url> pnpm exec tsx packages/billing/src/backfill-trial-ends-at.ts
import { prisma } from "@one-brain/db";
import { trialEndDate } from "./plans.js";

async function main() {
  const result = await prisma.tenant.updateMany({
    where: { subscription: { is: null } },
    data: { trialEndsAt: trialEndDate() }
  });
  console.log(`[backfill] started 14-day trial for ${result.count} tenant(s)`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
