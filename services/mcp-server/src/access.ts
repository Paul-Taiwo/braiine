import { prisma } from "@one-brain/ingest-service";
import type { Claims } from "@one-brain/contracts";

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { orgTenantIds: string[]; expiresAt: number }>();

// Org knowledge trickles down: reads span the session workspace, the personal
// workspace, and every org the user is a member of.
export async function accessibleTenantIds(claims: Claims): Promise<string[]> {
  const now = Date.now();
  const cached = cache.get(claims.sub);
  let orgTenantIds = cached && cached.expiresAt > now ? cached.orgTenantIds : null;

  if (!orgTenantIds) {
    const memberships = await prisma.userTenantMembership.findMany({
      where: { userId: claims.sub },
      select: { tenantId: true }
    });
    orgTenantIds = memberships.map((m) => m.tenantId);
    cache.set(claims.sub, { orgTenantIds, expiresAt: now + CACHE_TTL_MS });
  }

  const ids = new Set<string>([claims.tenant_id]);
  if (claims.personal_tenant_id) ids.add(claims.personal_tenant_id);
  for (const id of orgTenantIds) ids.add(id);
  return [...ids];
}

export async function additionalReadTenantIds(claims: Claims, primaryTenantId: string): Promise<string[] | undefined> {
  const all = await accessibleTenantIds(claims);
  const extra = all.filter((id) => id !== primaryTenantId);
  return extra.length > 0 ? extra : undefined;
}

export async function isMemberOfTenant(claims: Claims, tenantId: string): Promise<boolean> {
  const all = await accessibleTenantIds(claims);
  return all.includes(tenantId);
}

export function clearAccessCache(): void {
  cache.clear();
}
