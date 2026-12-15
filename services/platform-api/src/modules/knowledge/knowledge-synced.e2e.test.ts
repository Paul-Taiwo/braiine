import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@one-brain/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@one-brain/storage')>()),
  putObject: vi.fn(async () => undefined),
  deleteObject: vi.fn(async () => undefined),
}));
vi.mock('./index-enqueuer.js', () => ({ enqueueArtifactIndexJob: vi.fn(async () => undefined) }));

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import { KnowledgeService } from './knowledge.service.js';
import { FolderService } from './folders/folder.service.js';

class TestPrismaService extends PrismaService {
  override readonly client: PrismaClient;
  constructor(client: PrismaClient) { super(); this.client = client; }
}

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const service = new KnowledgeService(new TestPrismaService(db), {} as ContentCacheService);
const folders = new FolderService(new TestPrismaService(db));
const tenantId = randomUUID();
const otherTenantId = randomUUID();
const userId = randomUUID();
const connectorFolderId = randomUUID();
const docsFolderId = randomUUID();
const syncedArtifactId = randomUUID();
const uploadedArtifactId = randomUUID();
const connectionId = `conn_${randomUUID().slice(0, 8)}`;
const rootId = `root_${randomUUID().slice(0, 8)}`;
const lastSyncedAt = new Date('2026-10-28T10:00:00Z');
const externalUrl = 'https://github.com/acme/handbook/blob/main/docs/deploys.md';

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Synced section test' } });
  await db.user.create({ data: { id: userId, email: `${userId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId, tenantId, role: 'owner' } });
  await db.knowledgeFolder.createMany({ data: [
    { id: connectorFolderId, tenantId, name: 'acme/handbook', folderKind: 'connector',
      scopeType: 'org', scopeId: tenantId, createdBy: `connection:${connectionId}` },
    { id: docsFolderId, tenantId, name: 'Uploads', folderKind: 'docs',
      scopeType: 'org', scopeId: tenantId, createdBy: userId },
  ] });
  await db.connection.create({ data: { id: connectionId, tenantId, kind: 'github',
    credentialsEncrypted: 'x', createdBy: userId } });
  await db.syncRoot.create({ data: { id: rootId, tenantId, connectionId, externalId: '42',
    title: 'acme/handbook', rootType: 'repo', folderId: connectorFolderId, lastSyncedAt } });
  await db.artifact.createMany({ data: [
    { id: syncedArtifactId, tenantId, name: 'docs/deploys.md', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `synced-test/${randomUUID()}`, scopeType: 'org', scopeId: tenantId,
      folderId: connectorFolderId, storedBy: `connection:${connectionId}` },
    { id: uploadedArtifactId, tenantId, name: 'Runbook', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `synced-test/${randomUUID()}`, scopeType: 'org', scopeId: tenantId,
      folderId: docsFolderId, storedBy: userId },
  ] });
  await db.syncedDocument.create({ data: { id: randomUUID(), tenantId, syncRootId: rootId,
    externalId: '42:docs/deploys.md', externalRevision: 'r1', externalUrl, artifactId: syncedArtifactId } });

  await db.tenant.create({ data: { id: otherTenantId, name: 'Other synced tenant' } });
  await db.connection.create({ data: { id: `${connectionId}_other`, tenantId: otherTenantId, kind: 'notion',
    credentialsEncrypted: 'x', createdBy: userId } });
  await db.syncRoot.create({ data: { id: `${rootId}_other`, tenantId: otherTenantId,
    connectionId: `${connectionId}_other`, externalId: 'p', title: 'Other', rootType: 'page' } });
  await db.artifact.create({ data: { id: uploadedArtifactId, tenantId: otherTenantId, name: 'Same id elsewhere',
    artifactType: 'doc', mimeType: 'text/markdown', storageKey: `synced-test/${randomUUID()}`,
    scopeType: 'org', scopeId: otherTenantId } });
  await db.syncedDocument.create({ data: { id: randomUUID(), tenantId: otherTenantId, syncRootId: `${rootId}_other`,
    externalId: 'p', externalRevision: 'r1', externalUrl: 'https://www.notion.so/other-tenant-page',
    artifactId: uploadedArtifactId } });
});

afterAll(async () => {
  const tenants = { tenantId: { in: [tenantId, otherTenantId] } };
  await db.syncedDocument.deleteMany({ where: tenants });
  await db.artifact.deleteMany({ where: tenants });
  await db.syncRoot.deleteMany({ where: tenants });
  await db.connection.deleteMany({ where: tenants });
  await db.knowledgeFolder.deleteMany({ where: tenants });
  await db.eventLog.deleteMany({ where: tenants });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.deleteMany({ where: { id: userId } });
  await db.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } });
  await db.$disconnect();
});

describe('Knowledge Base synced section', () => {
  it('counts synced documents as synced, not as uploaded documents', async () => {
    const tree = await service.getTree(tenantId, userId);
    const org = tree.scopes.find((s) => s.scope === 'org')!;
    const count = (type: string) => org.types.find((t) => t.type === type)?.count ?? 0;
    expect(count('synced')).toBe(1);
    expect(count('doc')).toBe(1);
  });

  it('says which source and synced item a connector folder belongs to', async () => {
    const list = await folders.listFolders(tenantId, userId, undefined, 'root', 'org');
    const connector = list.find((f) => f.id === connectorFolderId)!;
    const docs = list.find((f) => f.id === docsFolderId)!;
    expect(connector.source).toEqual({ kind: 'github', rootId, lastSyncedAt: lastSyncedAt.toISOString() });
    expect(docs.source).toBeNull();
    expect((await folders.getFolder(tenantId, userId, connectorFolderId)).source?.kind).toBe('github');
  });

  it('links a synced document back to its source', async () => {
    const page = await service.getItems(tenantId, userId, 'doc', 'org', undefined, 1, 20, connectorFolderId);
    expect(page.items.map((i) => i.metadata.externalUrl)).toEqual([externalUrl]);
    const uploaded = await service.getItems(tenantId, userId, 'doc', 'org', undefined, 1, 20, docsFolderId);
    expect(uploaded.items[0].metadata.externalUrl).toBeUndefined();
    const detail = await service.getItem(syncedArtifactId, 'doc', tenantId, undefined, userId);
    expect(detail.metadata.externalUrl).toBe(externalUrl);
  });

  it('never borrows a source link from another workspace that reuses the same document id', async () => {
    const page = await service.getItems(tenantId, userId, 'doc', 'org', undefined, 1, 20, docsFolderId);
    expect(page.items.map((i) => i.id)).toEqual([uploadedArtifactId]);
    expect(page.items[0].metadata.externalUrl).toBeUndefined();
    const detail = await service.getItem(uploadedArtifactId, 'doc', tenantId, undefined, userId);
    expect(detail.metadata.externalUrl).toBeUndefined();
  });

  it('keeps a synced folder managed by its connection', async () => {
    const roles = ['owner'];
    await expect(folders.updateFolder(tenantId, userId, connectorFolderId,
      { name: 'Renamed', operationId: randomUUID() }, undefined, roles)).rejects.toThrow(/connection/i);
    await expect(folders.deleteFolder(tenantId, userId, connectorFolderId, undefined, roles, randomUUID()))
      .rejects.toThrow(/connection/i);
    await expect(folders.moveToFolder(tenantId, userId, uploadedArtifactId, connectorFolderId, undefined, roles,
      randomUUID())).rejects.toThrow(/connection/i);
    await expect(service.createItem(tenantId, userId, { type: 'doc', title: 'Added by hand', content: 'x',
      folderId: connectorFolderId, scopeType: 'org', operationId: randomUUID() })).rejects.toThrow(/connection/i);
    const folder = await db.knowledgeFolder.findUnique({ where: { id: connectorFolderId } });
    expect(folder?.name).toBe('acme/handbook');
    expect(await db.artifact.count({ where: { tenantId, folderId: connectorFolderId } })).toBe(1);
  });
});
