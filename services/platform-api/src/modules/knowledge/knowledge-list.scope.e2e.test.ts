import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const otherUserId = randomUUID();
const privateFolderId = randomUUID();
const privateArtifactId = randomUUID();
const ownFolderId = randomUUID();
const ownArtifactId = randomUUID();

beforeAll(async () => {
  await db.$connect();
  await db.tenant.createMany({ data: [
    { id: tenantId, name: 'Knowledge list scope test' },
    { id: otherTenantId, name: 'Other tenant' },
  ] });
  await db.user.createMany({ data: [
    { id: userId, email: `${userId}@example.test` },
    { id: otherUserId, email: `${otherUserId}@example.test` },
  ] });
  await db.userTenantMembership.createMany({ data: [
    { userId, tenantId, role: 'owner' },
    { userId: otherUserId, tenantId, role: 'member' },
  ] });
  await db.task.createMany({ data: [
    { id: randomUUID(), tenantId, title: 'My task', scopeType: 'individual', scopeId: userId },
    { id: randomUUID(), tenantId, title: 'Other private task', scopeType: 'individual', scopeId: otherUserId },
    { id: randomUUID(), tenantId, title: 'Team task', scopeType: 'org', scopeId: tenantId },
    { id: randomUUID(), tenantId: otherTenantId, title: 'Other tenant task', scopeType: 'org', scopeId: otherTenantId },
  ] });
  await db.decision.createMany({ data: [
    { id: randomUUID(), tenantId, title: 'My decision', scopeType: 'individual', scopeId: userId },
    { id: randomUUID(), tenantId, title: 'Other private decision', scopeType: 'individual', scopeId: otherUserId },
    { id: randomUUID(), tenantId, title: 'Team decision', scopeType: 'org', scopeId: tenantId },
  ] });
  await db.convention.createMany({ data: [
    { id: randomUUID(), tenantId, key: 'my-convention', value: 'mine', source: 'test', scopeType: 'individual', scopeId: userId },
    { id: randomUUID(), tenantId, key: 'other-convention', value: 'private', source: 'test', scopeType: 'individual', scopeId: otherUserId },
    { id: randomUUID(), tenantId, key: 'team-convention', value: 'shared', source: 'test', scopeType: 'org', scopeId: tenantId },
  ] });
  await db.fact.createMany({ data: [
    { id: randomUUID(), tenantId, key: 'my-fact', valueJson: { value: 'mine' }, scopeType: 'individual', scopeId: userId, storedBy: userId },
    { id: randomUUID(), tenantId, key: 'other-private-fact', valueJson: { value: 'secret' }, scopeType: 'individual', scopeId: otherUserId, storedBy: otherUserId },
    { id: randomUUID(), tenantId, key: 'team-fact', valueJson: { value: 'shared' }, scopeType: 'org', scopeId: tenantId, storedBy: otherUserId },
    { id: randomUUID(), tenantId, key: 'my-team-fact', valueJson: { value: 'shared' }, scopeType: 'org', scopeId: tenantId, storedBy: userId },
  ] });
  await db.knowledgeFolder.create({ data: {
    id: privateFolderId, tenantId, name: 'Other private folder', folderKind: 'docs',
    scopeType: 'individual', scopeId: otherUserId, createdBy: otherUserId,
  } });
  await db.knowledgeFolder.create({ data: {
    id: ownFolderId, tenantId, name: 'My folder', folderKind: 'docs',
    scopeType: 'individual', scopeId: userId, createdBy: userId,
  } });
  await db.artifact.create({ data: {
    id: privateArtifactId, tenantId, name: 'Other private document', artifactType: 'doc',
    mimeType: 'text/plain', storageKey: `scope-test/${randomUUID()}`,
    scopeType: 'individual', scopeId: otherUserId, folderId: privateFolderId,
  } });
  await db.artifact.create({ data: {
    id: ownArtifactId, tenantId, name: 'My document', artifactType: 'doc',
    mimeType: 'text/plain', storageKey: `scope-test/${randomUUID()}`,
    scopeType: 'individual', scopeId: userId,
  } });
});

afterAll(async () => {
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.knowledgeFolder.deleteMany({ where: { tenantId } });
  await db.convention.deleteMany({ where: { tenantId } });
  await db.fact.deleteMany({ where: { tenantId } });
  await db.decision.deleteMany({ where: { tenantId } });
  await db.task.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
  await db.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } });
  await db.$disconnect();
});

describe('Knowledge Base list scope', () => {
  it('includes the task revision needed for single and bulk delete', async () => {
    const result = await service.getItems(tenantId, userId, 'task', undefined, undefined, 1, 100);
    expect(result.items.find((item) => item.title === 'My task')?.metadata).toMatchObject({ revision: 1 });
  });
  it.each([
    ['task', ['My task', 'Team task']],
    ['decision', ['My decision', 'Team decision']],
    ['convention', ['my-convention', 'team-convention']],
  ])('lists only visible %s records when scope is omitted', async (type, expected) => {
    const result = await service.getItems(tenantId, userId, type, undefined, undefined, 1, 100);
    expect(result.items.map((item) => item.title).sort()).toEqual(expected.sort());
    expect(result.total).toBe(expected.length);
  });

  it('does not expose a private document through a folder-filtered list', async () => {
    for (const type of ['doc', 'all']) {
      const result = await service.getItems(tenantId, userId, type, undefined, undefined, 1, 100, privateFolderId);
      expect(result.items).toEqual([]);
      expect(result.total).toBe(0);
    }
  });

  it('excludes another member\'s private records from the graph', async () => {
    const graph = await service.getGraph(tenantId, userId);
    const labels = graph.nodes.map((node) => node.label);
    expect(labels).toContain('my-fact');
    expect(labels).toContain('team-fact');
    expect(labels).toContain('My task');
    expect(labels).not.toContain('other-private-fact');
    expect(labels).not.toContain('Other private task');
    expect(labels).not.toContain('Other private decision');
    expect(labels).not.toContain('other-convention');
    expect(labels).not.toContain('Other private document');
  });

  it('links extracted records to the visible document they came from', async () => {
    const ids = { fact: randomUUID(), decision: randomUUID(), task: randomUUID(), hidden: randomUUID() };
    const fromOwn = `artifact://${ownArtifactId}`;
    await db.fact.createMany({ data: [
      { id: ids.fact, tenantId, key: 'extracted-fact', valueJson: { value: 'x' }, scopeType: 'org', scopeId: tenantId,
        storedBy: userId, sourceRef: fromOwn },
      { id: ids.hidden, tenantId, key: 'from-private-doc', valueJson: { value: 'x' }, scopeType: 'org', scopeId: tenantId,
        storedBy: otherUserId, sourceRef: `artifact://${privateArtifactId}` },
    ] });
    await db.decision.create({ data: { id: ids.decision, tenantId, title: 'Extracted decision', scopeType: 'org', scopeId: tenantId, sourceRef: fromOwn } });
    await db.task.create({ data: { id: ids.task, tenantId, title: 'Extracted task', scopeType: 'org', scopeId: tenantId, sourceRef: fromOwn } });
    try {
      const graph = await service.getGraph(tenantId, userId);
      const derived = graph.edges.filter((edge) => edge.edgeKind === 'derived_from');
      expect(derived.map((edge) => [edge.source, edge.target]).sort()).toEqual(
        [[ids.fact, ownArtifactId], [ids.decision, ownArtifactId], [ids.task, ownArtifactId]].sort());
    } finally {
      await db.fact.deleteMany({ where: { id: { in: [ids.fact, ids.hidden] } } });
      await db.decision.deleteMany({ where: { id: ids.decision } });
      await db.task.deleteMany({ where: { id: ids.task } });
    }
  });

  it('classifies fact tree counts by scope rather than author', async () => {
    const tree = await service.getTree(tenantId, userId);
    const personal = tree.scopes.find((scope) => scope.scope === 'personal');
    const org = tree.scopes.find((scope) => scope.scope === 'org');
    expect(personal?.types.find((type) => type.type === 'fact')?.count).toBe(1);
    expect(org?.types.find((type) => type.type === 'fact')?.count).toBe(2);
  });

  it('denies another member access to private folder details and mutations', async () => {
    await expect(folders.getFolder(tenantId, userId, privateFolderId)).rejects.toThrow('Folder not found');
    await expect(folders.updateFolder(tenantId, userId, privateFolderId, { name: 'stolen' })).rejects.toThrow('Folder not found');
    await expect(folders.deleteFolder(tenantId, userId, privateFolderId)).rejects.toThrow('Knowledge item not found');
    await expect(folders.moveToFolder(tenantId, userId, privateArtifactId, null)).rejects.toThrow('Artifact not found');
    await expect(folders.moveToFolder(tenantId, userId, ownArtifactId, privateFolderId)).rejects.toThrow('Target folder not found');
    expect((await folders.getFolder(tenantId, otherUserId, privateFolderId)).name).toBe('Other private folder');
    expect((await db.artifact.findFirstOrThrow({ where: { id: ownArtifactId, tenantId } })).folderId).toBeNull();
  });

  it('requires an org admin to create or modify an org folder', async () => {
    const input = { name: 'Team docs', folderKind: 'docs', scopeType: 'org', scopeId: tenantId,
      operationId: randomUUID() };
    await expect(folders.createFolder(tenantId, userId, input, undefined, ['member'])).rejects.toThrow('Org folders require admin access');
    const created = await folders.createFolder(tenantId, userId, input, undefined, ['owner']);
    await expect(folders.updateFolder(tenantId, otherUserId, created.id,
      { name: 'stolen', operationId: randomUUID() }, undefined, ['member'])).rejects.toThrow('Folder not found');
    expect((await folders.getFolder(tenantId, otherUserId, created.id)).name).toBe('Team docs');
  });
});
