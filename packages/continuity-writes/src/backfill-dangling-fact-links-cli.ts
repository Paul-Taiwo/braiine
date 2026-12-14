import { prisma } from "@one-brain/db";
import { backfillDanglingFactLinks } from "./backfill-dangling-fact-links.js";

try {
  const result = await backfillDanglingFactLinks({ onBatch: ({ scanned, updated }) => {
    process.stdout.write(`${scanned} facts scanned, ${updated} links repaired\n`);
  } });
  process.stdout.write(`Done: ${result.scanned} facts scanned, ${result.updated} links repaired\n`);
} finally {
  await prisma.$disconnect();
}
