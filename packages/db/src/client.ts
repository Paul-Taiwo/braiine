import { Prisma, PrismaClient } from "@prisma/client";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL env var is required");
}

// Singleton pattern — prevents exhausting connection pools in dev with hot reload.
const globalForPrisma = global as typeof global & { prisma?: PrismaClient };

const isQuietProcess =
  process.env.DATABASE_QUIET === "1" || process.argv.some((arg) => arg.includes("mcp-server/src/stdio"));

const prismaLogConfig: Prisma.LogLevel[] = isQuietProcess
  ? []
  : process.env.DATABASE_DEBUG === "1"
    ? ["query", "error", "warn"]
    : ["error"];

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: prismaLogConfig
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
