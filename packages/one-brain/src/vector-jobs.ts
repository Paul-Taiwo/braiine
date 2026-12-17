import { setTimeout as sleep } from "node:timers/promises";

const DRAIN_POLL_MS = 250;
const SETTLE_POLL_MS = 2000;
const OPEN_STATUSES = ["pending", "dispatching"];
const VECTOR_QUEUE = "vector-index";
const REEMBED_INCOMPLETE_MESSAGE = "Some records could not be re-embedded. Run: one-brain setup";

export type Settled = "done" | "dead" | "timeout";

async function jobCounts(tenantId: string): Promise<{ open: number; dead: number }> {
  const { prisma } = await import("@one-brain/db");
  const where = { tenantId, queueName: VECTOR_QUEUE };
  const [open, dead] = await Promise.all([
    prisma.continuityOutbox.count({ where: { ...where, status: { in: OPEN_STATUSES } } }),
    prisma.continuityOutbox.count({ where: { ...where, status: "dead" } }),
  ]);
  return { open, dead };
}

export async function drainUntilSettled(tenantId: string): Promise<void> {
  const { drainVectorOutbox } = await import("@one-brain/continuity-writes");
  for (;;) {
    await drainVectorOutbox({ tenantId });
    const { open, dead } = await jobCounts(tenantId);
    if (dead > 0) throw new Error(REEMBED_INCOMPLETE_MESSAGE);
    if (open === 0) return;
    await sleep(DRAIN_POLL_MS);
  }
}

export async function waitForVectorJobsToSettle(tenantId: string, limitMs: number, pollMs: number = SETTLE_POLL_MS): Promise<Settled> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const { open, dead } = await jobCounts(tenantId);
    if (dead > 0) return "dead";
    if (open === 0) return "done";
    if (Date.now() >= deadline) return "timeout";
    await sleep(pollMs, undefined, { ref: false });
  }
}
