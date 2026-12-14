import { prisma } from "@one-brain/db";

export function currentPeriodStart(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

function periodEndFor(periodStart: Date): Date {
  return new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 1);
}

export async function recordRetrieval(tenantId: string, now: Date = new Date()): Promise<void> {
  const periodStart = currentPeriodStart(now);
  await prisma.usageRecord.upsert({
    where: { tenantId_periodStart: { tenantId, periodStart } },
    create: { tenantId, periodStart, periodEnd: periodEndFor(periodStart), operationCount: 1 },
    update: { operationCount: { increment: 1 } }
  });
}

export async function getCreditsUsed(tenantId: string, now: Date = new Date()): Promise<number> {
  const record = await prisma.usageRecord.findUnique({
    where: { tenantId_periodStart: { tenantId, periodStart: currentPeriodStart(now) } }
  });
  return record?.operationCount ?? 0;
}
