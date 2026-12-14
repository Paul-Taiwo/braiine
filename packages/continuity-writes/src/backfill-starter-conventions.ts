import { prisma } from "@one-brain/db";
import { seedNeverSeededStarterConventions } from "./index.js";

const seeded = await seedNeverSeededStarterConventions();
process.stdout.write(`${seeded} tenants given starter conventions\n`);
await prisma.$disconnect();
