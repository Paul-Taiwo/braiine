import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall as dispatchToolCallRaw } from "@one-brain/mcp-server";

const pending = new Map<string, Promise<void>>();

async function ensureMember(claims: { sub: string; tenant_id: string; roles: string[] }): Promise<void> {
  if (!claims.sub || !claims.tenant_id) return;
  const key = `${claims.tenant_id}:${claims.sub}`;
  let task = pending.get(key);
  if (!task) {
    task = (async () => {
      await prisma.tenant.createMany({ data: [{ id: claims.tenant_id, name: claims.tenant_id }],
        skipDuplicates: true });
      await prisma.user.createMany({ data: [{ id: claims.sub, email: `${claims.sub}@eval.local` }],
        skipDuplicates: true });
      await prisma.userTenantMembership.createMany({ data: [{ userId: claims.sub,
        tenantId: claims.tenant_id, role: claims.roles[0] ?? "member" }], skipDuplicates: true });
    })();
    pending.set(key, task);
  }
  await task;
}

export async function dispatchToolCall(...args: Parameters<typeof dispatchToolCallRaw>): ReturnType<typeof dispatchToolCallRaw> {
  await ensureMember(args[2].claims);
  return dispatchToolCallRaw(...args);
}
