import { Prisma } from "@prisma/client";

const tagged = new WeakSet<object>();

export async function tagContinuityTransaction(tx: Prisma.TransactionClient): Promise<void> {
  if (tagged.has(tx)) return;
  await tx.$executeRaw`SET LOCAL application_name = 'one-brain/continuity-writes'`;
  tagged.add(tx);
}
