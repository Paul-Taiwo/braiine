import { prisma } from "@one-brain/ingest-service";

const pending = new Map<string, Promise<void>>();

export function ensureTestMembership(claims: { sub: string; tenant_id: string; roles: string[] }): Promise<void> {
  if (!claims.sub || !claims.tenant_id) return Promise.resolve();
  const key = `${claims.tenant_id}:${claims.sub}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const task = (async () => {
    await prisma.tenant.upsert({
      where: { id: claims.tenant_id },
      create: { id: claims.tenant_id, name: claims.tenant_id },
      update: {}
    });
    await prisma.user.upsert({
      where: { id: claims.sub },
      create: { id: claims.sub, email: `${claims.sub}@mcp-test.local` },
      update: {}
    });
    await prisma.userTenantMembership.upsert({
      where: { userId_tenantId: { userId: claims.sub, tenantId: claims.tenant_id } },
      create: { userId: claims.sub, tenantId: claims.tenant_id, role: claims.roles[0] ?? "member" },
      update: { role: claims.roles[0] ?? "member" }
    });
  })();
  pending.set(key, task);
  return task;
}
