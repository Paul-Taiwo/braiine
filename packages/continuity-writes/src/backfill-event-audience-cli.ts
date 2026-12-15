import { prisma } from "@one-brain/db";
import { backfillEventAudience } from "./backfill-event-audience.js";

try {
  const result = await backfillEventAudience({ onBatch: ({ scanned, updated }) => {
    process.stdout.write(`${scanned} events scanned, ${updated} audiences added\n`);
  } });
  process.stdout.write(`Done: ${result.scanned} events scanned, ${result.updated} audiences added\n`);
} finally {
  await prisma.$disconnect();
}
