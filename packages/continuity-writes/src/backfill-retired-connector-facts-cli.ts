import { prisma } from "@one-brain/db";
import { backfillRetiredConnectorFacts } from "./backfill-retired-connector-facts.js";

try {
  const result = await backfillRetiredConnectorFacts({ onBatch: ({ scanned, updated }) => {
    process.stdout.write(`${scanned} facts scanned, ${updated} archive markers added\n`);
  } });
  process.stdout.write(`Done: ${result.scanned} facts scanned, ${result.updated} archive markers added\n`);
} finally {
  await prisma.$disconnect();
}
