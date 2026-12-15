import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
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
const tenantId = randomUUID();
const personalTenantId = randomUUID();
const otherTenantId = randomUUID();
const userId = randomUUID();
const otherUserId = randomUUID();
const connectorFolderId = randomUUID();
const skillsFolderId = randomUUID();
const connectionId = `conn_${randomUUID().slice(0, 8)}`;
const externalUrl = 'https://github.com/acme/handbook/blob/main/runbook.md';

type Seed = { name: string; artifactType?: string; tenant?: string; scopeType?: string; scopeId?: string;
  folderId?: string; visibility?: string };
const ids = new Map<string, string>();

function artifact(seed: Seed) {
  const id = randomUUID();
  ids.set(seed.name, id);
  const tenant = seed.tenant ?? tenantId;
  return {
    id, tenantId: tenant, name: seed.name, artifactType: seed.artifactType ?? 'doc', mimeType: 'text/markdown',
    storageKey: `search-test/${id}`, scopeType: seed.scopeType ?? 'org', scopeId: seed.scopeId ?? tenant,
    folderId: seed.folderId ?? null, visibility: seed.visibility ?? 'org',
  };
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.createMany({ data: [
    { id: tenantId, name: 'Search test' },
    { id: personalTenantId, name: 'Search personal', isPersonal: true },
    { id: otherTenantId, name: 'Search other' },
  ] });
  await db.user.createMany({ data: [
    { id: userId, email: `${userId}@example.test` },
    { id: otherUserId, email: `${otherUserId}@example.test` },
  ] });
  await db.userTenantMembership.createMany({ data: [
    { userId, tenantId, role: 'member' },
    { userId: otherUserId, tenantId, role: 'member' },
  ] });
  await db.knowledgeFolder.createMany({ data: [
    { id: connectorFolderId, tenantId, name: 'acme/handbook', folderKind: 'connector',
      scopeType: 'org', scopeId: tenantId, createdBy: `connection:${connectionId}` },
    { id: skillsFolderId, tenantId, name: 'Deploy skills', folderKind: 'skills',
      scopeType: 'org', scopeId: tenantId, createdBy: userId },
  ] });
  await db.connection.create({ data: { id: connectionId, tenantId, kind: 'github',
    credentialsEncrypted: 'x', createdBy: userId } });
  const rootId = `root_${randomUUID().slice(0, 8)}`;
  await db.syncRoot.create({ data: { id: rootId, tenantId, connectionId, externalId: '42',
    title: 'acme/handbook', rootType: 'repo', folderId: connectorFolderId } });
  await db.artifact.createMany({ data: [
    artifact({ name: 'Runbook loose doc' }),
    artifact({ name: 'runbook skill', artifactType: 'skill', folderId: skillsFolderId }),
    artifact({ name: 'Runbook data', artifactType: 'data' }),
    artifact({ name: 'runbook.md', folderId: connectorFolderId }),
    artifact({ name: 'Runbook archived', visibility: 'archived' }),
    artifact({ name: 'Runbook template', artifactType: 'template' }),
    artifact({ name: 'Runbook mine', scopeType: 'individual', scopeId: userId }),
    artifact({ name: 'Runbook personal tenant', tenant: personalTenantId, scopeType: 'individual', scopeId: userId }),
    artifact({ name: 'Runbook someone else', scopeType: 'individual', scopeId: otherUserId }),
    artifact({ name: 'Runbook other tenant', tenant: otherTenantId }),
    artifact({ name: '100% done' }),
    artifact({ name: '1000 done' }),
    artifact({ name: 'a_b notes' }),
    artifact({ name: 'axb notes' }),
    ...Array.from({ length: 51 }, (_, i) => artifact({ name: `bulk entry ${i}` })),
  ] });
  await db.syncedDocument.create({ data: { id: randomUUID(), tenantId, syncRootId: rootId,
    externalId: '42:runbook.md', externalRevision: 'r1', externalUrl, artifactId: ids.get('runbook.md')! } });
  const past = new Date(Date.now() - 60_000);
  const org = { tenantId, scopeType: 'org', scopeId: tenantId };
  await db.fact.createMany({ data: [
    { id: randomUUID(), ...org, key: 'runbook.fact', valueJson: { value: 'x' } },
    { id: randomUUID(), ...org, key: 'runbook.superseded', valueJson: { value: 'x' }, validUntil: past },
  ] });
  await db.decision.createMany({ data: [
    { id: randomUUID(), ...org, title: 'Runbook decision' },
    { id: randomUUID(), ...org, title: 'Runbook archived decision', status: 'archived' },
  ] });
  await db.task.create({ data: { id: randomUUID(), ...org, title: 'Runbook task' } });
  await db.convention.create({ data: { id: randomUUID(), ...org, key: 'runbook.convention', value: 'x', source: 'test' } });
});

afterAll(async () => {
  const tenants = { tenantId: { in: [tenantId, personalTenantId, otherTenantId] } };
  await db.syncedDocument.deleteMany({ where: tenants });
  await db.artifact.deleteMany({ where: tenants });
  await db.fact.deleteMany({ where: tenants });
  await db.decision.deleteMany({ where: tenants });
  await db.task.deleteMany({ where: tenants });
  await db.convention.deleteMany({ where: tenants });
  await db.syncRoot.deleteMany({ where: tenants });
  await db.connection.deleteMany({ where: tenants });
  await db.knowledgeFolder.deleteMany({ where: tenants });
  await db.userTenantMembership.deleteMany({ where: tenants });
  await db.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
  await db.tenant.deleteMany({ where: { id: { in: [tenantId, personalTenantId, otherTenantId] } } });
  await db.$disconnect();
});

const names = (result: { items: Array<{ title: string }> }) => result.items.map((item) => item.title).sort();

describe('knowledge search', () => {
  it('finds files in every section with where each one lives', async () => {
    const result = await service.search(tenantId, userId, { q: 'runbook', scope: 'org' }, personalTenantId);
    expect(names(result)).toEqual(['Runbook data', 'Runbook decision', 'Runbook loose doc', 'Runbook task',
      'runbook skill', 'runbook.convention', 'runbook.fact', 'runbook.md']);
    const byName = new Map(result.items.map((item) => [item.title, item]));
    expect(byName.get('runbook.md')).toMatchObject({ section: 'synced',
      folder: { id: connectorFolderId, name: 'acme/handbook' }, metadata: { externalUrl } });
    expect(byName.get('runbook skill')).toMatchObject({ section: 'skills',
      folder: { id: skillsFolderId, name: 'Deploy skills' } });
    expect(byName.get('Runbook loose doc')).toMatchObject({ section: 'docs', folder: null });
    expect(byName.get('Runbook data')).toMatchObject({ section: 'data', folder: null });
    for (const [title, type] of [['runbook.fact', 'fact'], ['Runbook decision', 'decision'],
      ['Runbook task', 'task'], ['runbook.convention', 'convention']]) {
      expect(byName.get(title)).toMatchObject({ type, section: 'data', folder: null });
    }
  });

  it('only returns files the caller can already see', async () => {
    expect(names(await service.search(tenantId, userId, { q: 'runbook', scope: 'personal' }, personalTenantId)))
      .toEqual(['Runbook mine', 'Runbook personal tenant']);
    const everything = names(await service.search(tenantId, userId, { q: 'runbook' }, personalTenantId));
    expect(everything).toContain('Runbook mine');
    expect(everything).toContain('Runbook personal tenant');
    expect(everything).not.toContain('Runbook someone else');
    expect(everything).not.toContain('Runbook other tenant');
    expect(everything).not.toContain('Runbook archived');
  });

  it('matches percent and underscore literally', async () => {
    expect(names(await service.search(tenantId, userId, { q: '0%', scope: 'org' }))).toEqual(['100% done']);
    expect(names(await service.search(tenantId, userId, { q: 'a_b', scope: 'org' }))).toEqual(['a_b notes']);
  });

  it('matches percent literally in the item list filter too', async () => {
    expect(names(await service.getItems(tenantId, userId, 'doc', 'org', '0%', 1, 20))).toEqual(['100% done']);
  });

  it('rejects a query that is too short or too long', async () => {
    await expect(service.search(tenantId, userId, { q: ' a ' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.search(tenantId, userId, { q: 'x'.repeat(101) })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('caps the page and says when more matches exist', async () => {
    const page = await service.search(tenantId, userId, { q: 'runbook', scope: 'org', limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    const capped = await service.search(tenantId, userId, { q: 'bulk entry', scope: 'org', limit: 500 });
    expect(capped.items).toHaveLength(50);
    expect(capped.hasMore).toBe(true);
  });

  it('never sends storage keys to the client', async () => {
    const searched = await service.search(tenantId, userId, { q: 'runbook', scope: 'org' });
    const listed = await service.getItems(tenantId, userId, 'doc', 'org', 'runbook', 1, 20);
    const detail = await service.getItem(ids.get('Runbook loose doc')!, 'doc', tenantId, undefined, userId);
    for (const item of [...searched.items, ...listed.items, detail]) {
      expect(item.metadata).not.toHaveProperty('storageKey');
    }
  });
});
