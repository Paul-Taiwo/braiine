import { folderSubtreeIds } from '@one-brain/db';
import type { PrismaService } from '../prisma/prisma.service.js';

export type AclResourceType = 'event' | 'fact' | 'decision' | 'task' | 'convention' | 'artifact' | 'folder';
export type Denial = { all: boolean; ids: string[] };
export type AclDenials = Map<string, Map<string, Denial>>;

const NO_DENIAL: Denial = { all: false, ids: [] };

export async function loadAclDenials(prisma: PrismaService, tenantIds: string[], userId: string): Promise<AclDenials> {
  const rules = await prisma.client.aclRule.findMany({
    where: {
      tenantId: { in: tenantIds }, effect: 'deny',
      subjectType: { in: ['principal', '*'] }, subjectId: { in: [userId, '*'] },
    },
    select: { tenantId: true, resourceType: true, resourceId: true },
  });
  const denials: AclDenials = new Map();
  for (const rule of rules) {
    const byType = denials.get(rule.tenantId) ?? new Map<string, Denial>();
    const denial = byType.get(rule.resourceType) ?? { all: false, ids: [] };
    if (rule.resourceId === '*') denial.all = true;
    else denial.ids.push(rule.resourceId);
    byType.set(rule.resourceType, denial);
    denials.set(rule.tenantId, byType);
  }
  await Promise.all([...denials].map(async ([tenantId, byType]) => {
    const folders = denialFor(denials, tenantId, 'folder');
    if (folders.all || folders.ids.length === 0) return;
    byType.set('folder', { all: false, ids: await folderSubtreeIds(prisma.client, tenantId, folders.ids) });
  }));
  return denials;
}

export function denialFor(denials: AclDenials, tenantId: string, type: AclResourceType): Denial {
  const byType = denials.get(tenantId);
  if (!byType) return NO_DENIAL;
  const exact = byType.get(type);
  const wildcard = byType.get('*');
  if (!wildcard) return exact ?? NO_DENIAL;
  return { all: wildcard.all || !!exact?.all, ids: [...wildcard.ids, ...(exact?.ids ?? [])] };
}

function blocked(tenantId: string, denial: Denial, field: string): Record<string, unknown> | null {
  if (denial.all) return field === 'id' ? { tenantId } : { tenantId, [field]: { not: null } };
  if (!denial.ids.length) return null;
  return field === 'id' ? { tenantId, id: { in: denial.ids } } : { tenantId, [field]: { in: denial.ids, not: null } };
}

export function notDeniedWhere(denials: AclDenials, type: AclResourceType): Record<string, unknown> {
  const conditions = [...denials.keys()].flatMap((tenantId) => [
    blocked(tenantId, denialFor(denials, tenantId, type), 'id'),
    ...(type === 'artifact' ? [blocked(tenantId, denialFor(denials, tenantId, 'folder'), 'folderId')] : []),
  ]).filter((condition): condition is Record<string, unknown> => condition !== null);
  return conditions.length ? { NOT: conditions } : {};
}
