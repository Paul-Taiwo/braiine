import { prisma } from "@one-brain/ingest-service";

/**
 * Flip revokedAt on the user's hook token. The next request bearing
 * this token's hash returns 401. Idempotent — re-revoking a revoked
 * token is a no-op.
 */
export async function revokeHookToken(id: string, userId: string): Promise<{ ok: boolean }> {
  const result = await prisma.hookToken.updateMany({
    where: { id, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return { ok: result.count > 0 };
}
