import { prisma } from "@one-brain/db";
import { copyTaskOperationReceipts } from "./index.js";

const tenants = await prisma.taskOperation.groupBy({ by: ["tenantId"] });
let copied = 0;
for (const tenant of tenants) copied += await copyTaskOperationReceipts(tenant.tenantId);
process.stdout.write(`${copied} legacy task receipts copied\n`);
await prisma.$disconnect();
