import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import { KnowledgeService } from './knowledge.service.js';

class TestPrismaService extends PrismaService {
  override readonly client: PrismaClient;
  constructor(client: PrismaClient) { super(); this.client = client; }
}

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const service = new KnowledgeService(new TestPrismaService(db), {} as ContentCacheService);
const orgId = randomUUID();
const personalId = randomUUID();
const userId = randomUUID();
const sharedId = randomUUID();
const visibleTwiceId = randomUUID();
const orgOnlyId = randomUUID();

beforeAll(async () => {
  await db.$connect();
  await db.tenant.createMany({ data: [
    { id: orgId, name: 'Identity org' }, { id: personalId, name: 'Identity personal', isPersonal: true },
  ] });
  await db.user.create({ data: { id: userId, email: `${userId}@example.test` } });
  await db.userTenantMembership.createMany({ data: [
    { userId, tenantId: orgId, role: 'owner' }, { userId, tenantId: personalId, role: 'owner' },
  ] });
  const doc = (tenantId: string, name: string, scopeType: string, scopeId: string) => ({
    id: sharedId, tenantId, name, artifactType: 'doc', mimeType: 'text/markdown',
    storageKey: `identity-test/${tenantId}/${sharedId}`, scopeType, scopeId, visibility: 'org',
  });
  await db.artifact.createMany({ data: [
    doc(orgId, 'org copy', 'org', orgId), doc(personalId, 'personal copy', 'individual', userId),
    { ...doc(orgId, 'visible org twin', 'org', orgId), id: visibleTwiceId, storageKey: `identity-test/org/${visibleTwiceId}` },
    { ...doc(personalId, 'visible personal twin', 'individual', userId), id: visibleTwiceId,
      storageKey: `identity-test/personal/${visibleTwiceId}` },
    { ...doc(orgId, 'denied org only', 'org', orgId), id: orgOnlyId, storageKey: `identity-test/org/${orgOnlyId}` },
  ] });
  await db.aclRule.createMany({ data: [sharedId, orgOnlyId].map((resourceId) => ({ id: randomUUID(), tenantId: orgId,
    resourceType: 'artifact', resourceId, subjectType: 'principal', subjectId: userId, effect: 'deny' })) });
});

afterAll(async () => {
  const tenants = { tenantId: { in: [orgId, personalId] } };
  await db.aclRule.deleteMany({ where: tenants });
  await db.continuityOperation.deleteMany({ where: tenants });
  await db.eventLog.deleteMany({ where: tenants });
  await db.workingState.deleteMany({ where: tenants });
  await db.vectorRecord.deleteMany({ where: tenants });
  await db.continuityOutbox.deleteMany({ where: tenants });
  await db.artifact.deleteMany({ where: tenants });
  await db.userTenantMembership.deleteMany({ where: tenants });
  await db.user.deleteMany({ where: { id: userId } });
  await db.tenant.deleteMany({ where: { id: { in: [orgId, personalId] } } });
  await db.$disconnect();
});

describe('items with the same id in the org and the personal workspace', () => {
  it('refuses to guess between two copies the caller can read', async () => {
    await expect(service.getItem(visibleTwiceId, 'doc', orgId, personalId, userId)).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not reveal a hidden copy by refusing to guess', async () => {
    expect((await service.getItem(sharedId, 'doc', orgId, personalId, userId)).title).toBe('personal copy');
  });

  it('opens the copy named by its origin, and keeps a denied copy hidden', async () => {
    expect((await service.getItem(sharedId, 'doc', orgId, personalId, userId, 'personal')).title).toBe('personal copy');
    await expect(service.getItem(sharedId, 'doc', orgId, personalId, userId, 'org')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getItemUrl(sharedId, orgId, personalId, userId, 'org')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('changes only the copy named by its origin', async () => {
    await service.archiveItem(sharedId, 'doc', orgId, personalId, userId, { operationId: randomUUID() }, 'personal');
    const rows = await db.artifact.findMany({ where: { id: sharedId }, select: { tenantId: true, visibility: true } });
    expect(Object.fromEntries(rows.map((row) => [row.tenantId, row.visibility])))
      .toEqual({ [orgId]: 'org', [personalId]: 'archived' });
  });

  it('keeps an explicit origin to its own workspace even when nothing is there', async () => {
    await expect(service.getItem(orgOnlyId, 'doc', orgId, personalId, userId, 'personal'))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('bulk delete removes only the copy the caller can read', async () => {
    await service.bulkDeleteItems([{ id: sharedId, type: 'doc' }], orgId, personalId, userId,
      { operationId: randomUUID() });
    const rows = await db.artifact.findMany({ where: { id: sharedId }, select: { tenantId: true } });
    expect(rows.map((row) => row.tenantId)).toEqual([orgId]);
  });
});
