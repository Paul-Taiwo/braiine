import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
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
const prisma = new TestPrismaService(db);
const service = new KnowledgeService(prisma, {} as ContentCacheService);
const folders = new FolderService(prisma);
const tenantId = randomUUID();
const otherTenantId = randomUUID();
const userId = randomUUID();
const colleagueId = randomUUID();
const id = {
  deniedFact: randomUUID(), visibleFact: randomUUID(), deniedDecision: randomUUID(),
  deniedDoc: randomUUID(), visibleDoc: randomUUID(), deniedFolder: randomUUID(), docInDeniedFolder: randomUUID(),
  childOfDenied: randomUUID(), docInChild: randomUUID(), visibleParent: randomUUID(), deniedChild: randomUUID(),
  grandchild: randomUUID(), docInGrandchild: randomUUID(),
};
const org = { tenantId, scopeType: 'org', scopeId: tenantId };

beforeAll(async () => {
  await db.$connect();
  await db.tenant.createMany({ data: [{ id: tenantId, name: 'ACL test' }, { id: otherTenantId, name: 'ACL other' }] });
  await db.user.createMany({ data: [
    { id: userId, email: `${userId}@example.test` }, { id: colleagueId, email: `${colleagueId}@example.test` },
  ] });
  await db.userTenantMembership.createMany({ data: [
    { userId, tenantId, role: 'owner' }, { userId: colleagueId, tenantId, role: 'owner' },
  ] });
  const folder = (folderId: string, name: string, parentId: string | null = null) => ({
    id: folderId, ...org, name, folderKind: 'docs', createdBy: userId, parentId,
  });
  await db.knowledgeFolder.create({ data: folder(id.deniedFolder, 'acl folder') });
  await db.knowledgeFolder.create({ data: folder(id.childOfDenied, 'child of denied', id.deniedFolder) });
  await db.knowledgeFolder.create({ data: folder(id.visibleParent, 'visible parent') });
  await db.knowledgeFolder.create({ data: folder(id.deniedChild, 'denied child', id.visibleParent) });
  await db.knowledgeFolder.create({ data: folder(id.grandchild, 'grandchild', id.deniedChild) });
  await db.fact.createMany({ data: [
    { id: id.deniedFact, ...org, key: 'acl.denied', valueJson: { value: 'x' } },
    { id: id.visibleFact, ...org, key: 'acl.visible', valueJson: { value: 'x' } },
  ] });
  await db.decision.create({ data: { id: id.deniedDecision, ...org, title: 'acl decision for everyone' } });
  const doc = (docId: string, name: string, folderId: string | null = null) => ({
    id: docId, ...org, name, artifactType: 'doc', mimeType: 'text/markdown', storageKey: `acl-test/${docId}`,
    visibility: 'org', folderId,
  });
  await db.artifact.createMany({ data: [
    doc(id.deniedDoc, 'acl denied doc'), doc(id.visibleDoc, 'acl visible doc'),
    doc(id.docInDeniedFolder, 'acl doc in denied folder', id.deniedFolder),
    doc(id.docInChild, 'nested doc in child', id.childOfDenied),
    doc(id.docInGrandchild, 'nested doc in grandchild', id.grandchild),
  ] });
  const rule = (resourceType: string, resourceId: string, subjectId: string = userId, tenant: string = tenantId) => ({
    id: randomUUID(), tenantId: tenant, resourceType, resourceId, subjectType: 'principal', subjectId, effect: 'deny',
  });
  await db.aclRule.createMany({ data: [
    rule('fact', id.deniedFact), rule('artifact', id.deniedDoc), rule('folder', id.deniedFolder),
    rule('folder', id.deniedChild),
    rule('decision', id.deniedDecision, '*'),
    rule('artifact', id.visibleDoc, userId, otherTenantId),
  ] });
});

afterAll(async () => {
  const tenants = { tenantId: { in: [tenantId, otherTenantId] } };
  await db.aclRule.deleteMany({ where: tenants });
  await db.artifact.deleteMany({ where: tenants });
  await db.knowledgeFolder.deleteMany({ where: tenants });
  await db.fact.deleteMany({ where: tenants });
  await db.decision.deleteMany({ where: tenants });
  await db.userTenantMembership.deleteMany({ where: tenants });
  await db.user.deleteMany({ where: { id: { in: [userId, colleagueId] } } });
  await db.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } });
  await db.$disconnect();
});

const titles = (result: { items: Array<{ title: string }> }) => result.items.map((item) => item.title).sort();

describe('knowledge deny rules', () => {
  it('hides denied items, and files in a denied folder, from lists and search', async () => {
    const listed = titles(await service.getItems(tenantId, userId, 'all', 'org', 'acl', 1, 50));
    expect(listed).toEqual(['acl visible doc', 'acl.visible']);
    const found = titles(await service.search(tenantId, userId, { q: 'acl', scope: 'org' }));
    expect(found).toEqual(['acl visible doc', 'acl.visible']);
  });

  it('applies a rule only to its subject, and a wildcard subject to everyone', async () => {
    const listed = titles(await service.getItems(tenantId, colleagueId, 'all', 'org', 'acl', 1, 50));
    expect(listed).toEqual(['acl denied doc', 'acl doc in denied folder', 'acl visible doc', 'acl.denied', 'acl.visible']);
  });

  it('leaves out denied items from the tree counts and the graph', async () => {
    const tree = await service.getTree(tenantId, userId);
    const orgCounts = Object.fromEntries(tree.scopes.find((s) => s.scope === 'org')!.types.map((t) => [t.type, t.count]));
    expect(orgCounts).toMatchObject({ fact: 1, doc: 1 });
    expect(orgCounts.decision).toBeUndefined();
    const graph = await service.getGraph(tenantId, userId);
    const nodeIds = new Set(graph.nodes.map((node) => node.id));
    for (const deniedId of [id.deniedFact, id.deniedDecision, id.deniedDoc, id.docInDeniedFolder]) {
      expect(nodeIds.has(deniedId)).toBe(false);
    }
    expect(nodeIds.has(id.visibleFact)).toBe(true);
  });

  it('treats a denied item as missing when read or changed', async () => {
    await expect(service.getItem(id.deniedFact, 'fact', tenantId, undefined, userId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getItem(id.docInDeniedFolder, 'doc', tenantId, undefined, userId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.archiveItem(id.deniedDoc, 'doc', tenantId, undefined, userId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getItemUrl(id.deniedDoc, tenantId, undefined, userId)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('hides a denied folder', async () => {
    const listed = await folders.listFolders(tenantId, userId);
    expect(listed.map((folder) => folder.id)).not.toContain(id.deniedFolder);
    await expect(folders.getFolder(tenantId, userId, id.deniedFolder)).rejects.toBeInstanceOf(NotFoundException);
    expect((await folders.getFolder(tenantId, colleagueId, id.deniedFolder)).id).toBe(id.deniedFolder);
  });

  it('hides everything beneath a denied folder, and does not count it', async () => {
    const listed = await folders.listFolders(tenantId, userId);
    const ids = listed.map((f) => f.id);
    for (const hidden of [id.childOfDenied, id.deniedChild, id.grandchild]) expect(ids).not.toContain(hidden);
    expect(listed.find((f) => f.id === id.visibleParent)?.childCount).toBe(0);
    await expect(folders.getFolder(tenantId, userId, id.grandchild)).rejects.toBeInstanceOf(NotFoundException);
    expect(titles(await service.search(tenantId, userId, { q: 'nested', scope: 'org' }))).toEqual([]);
    await expect(service.getItem(id.docInGrandchild, 'doc', tenantId, undefined, userId)).rejects.toBeInstanceOf(NotFoundException);
    expect(titles(await service.search(tenantId, colleagueId, { q: 'nested', scope: 'org' })))
      .toEqual(['nested doc in child', 'nested doc in grandchild']);
  });
});
