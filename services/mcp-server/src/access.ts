import { prisma } from "@one-brain/ingest-service";
import type { Claims } from "@one-brain/contracts";

const httpAccess = Symbol("httpAccess");
type Membership = { tenantId: string; role: string; isPersonal: boolean };
type BoundClaims = Claims & { [httpAccess]?: readonly Membership[] };

export function bindHttpAccess(claims: Claims, memberships: readonly Membership[]): Claims {
  Object.defineProperty(claims, httpAccess, { value: memberships });
  return claims;
}

export function httpAccessRole(claims: Claims, tenantId: string): string | undefined {
  return (claims as BoundClaims)[httpAccess]?.find((row) => row.tenantId === tenantId)?.role;
}

export async function accessibleTenantIds(claims: Claims,
  db: Pick<typeof prisma, "userTenantMembership" | "user"> = prisma): Promise<string[]> {
  const bound = (claims as BoundClaims)[httpAccess];
  if (bound) return bound.map((membership) => membership.tenantId);
  const memberships = await db.userTenantMembership.findMany({
    where: { userId: claims.sub },
    select: { tenantId: true }
  });
  if (memberships.length > 0) {
    const ids = memberships.map((membership) => membership.tenantId);
    return ids.includes(claims.tenant_id) ? ids : [];
  }

  const user = await db.user.findUnique({ where: { id: claims.sub }, select: { id: true } });
  if (user) return [];
  return [...new Set([claims.tenant_id, claims.personal_tenant_id].filter((id): id is string => !!id))];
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
