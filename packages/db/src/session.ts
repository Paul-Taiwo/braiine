import type { PrismaClient } from "@prisma/client";

export async function isAccessSessionActive(db: Pick<PrismaClient, "refreshToken">,
  userId: string, sessionId: string): Promise<boolean> {
  const rows = await db.refreshToken.findMany({
    where: { userId, sessionId,
      OR: [{ revokedAt: { not: null } }, { revokedAt: null, expiresAt: { gt: new Date() } }] },
    select: { revokedAt: true, expiresAt: true }
  });
  return rows.length > 0 && rows.every((row) => row.revokedAt === null)
    && rows.some((row) => row.expiresAt > new Date());
}
