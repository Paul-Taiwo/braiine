import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { commitArtifactReparent, commitFolderCreate, commitFolderDelete,
  commitFolderUpdate, prepareArtifactReparent, prepareFolderCreate,
  prepareFolderDelete, prepareFolderUpdate,
  resolveConnectionPrincipal } from '@one-brain/continuity-writes';
import type { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { archiveKnowledgeItem, restoreKnowledgeItem } from '../knowledge-mutations.js';
import { FolderService } from './folder.service.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const folders = new FolderService({ client: db } as PrismaService);
const tenantId = `folder-continuity-${randomUUID()}`;
const actorId = randomUUID();

async function stateVersion(): Promise<bigint> {
  const state = await db.workingState.findUnique({ where: {
    tenantId_scopeType_scopeId_stateKey: {
      tenantId, scopeType: 'individual', scopeId: actorId, stateKey: 'last_event',
    },
  } });
  return state?.version ?? 0n;
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Folder continuity' } });
  await db.user.create({ data: { id: actorId, email: `${actorId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
});

afterAll(async () => {
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.knowledgeFolder.deleteMany({ where: { tenantId } });
  await db.connection.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.delete({ where: { id: actorId } });
  await db.tenant.delete({ where: { id: tenantId } });
  await db.$disconnect();
});

describe('folder continuity writes', () => {
  it('requires caller operation IDs for create, update and reparent', async () => {
    await expect(folders.createFolder(tenantId, actorId, {
      name: 'No receipt key', folderKind: 'docs',
    })).rejects.toMatchObject({ status: 400 });
    const folder = await folders.createFolder(tenantId, actorId, {
      name: 'With receipt key', folderKind: 'docs', operationId: randomUUID(),
    });
    await expect(folders.updateFolder(tenantId, actorId, folder.id, {
      name: 'Changed',
    })).rejects.toMatchObject({ status: 400 });
    const artifactId = randomUUID();
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Move', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
      scopeType: 'individual', scopeId: actorId } });
    await expect(folders.moveToFolder(tenantId, actorId, artifactId, folder.id))
      .rejects.toMatchObject({ status: 400 });
  });
  it('deletes a folder subtree with one version, audits, receipt and durable cleanup', async () => {
    const root = await folders.createFolder(tenantId, actorId, {
      name: `Delete root ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const child = await folders.createFolder(tenantId, actorId, {
      name: `Delete child ${randomUUID()}`, folderKind: 'docs', parentId: root.id,
      operationId: randomUUID(),
    });
    const artifactId = randomUUID();
    const storageKey = `${tenantId}/artifacts/${artifactId}/source.md`;
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Delete document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey, folderId: child.id, scopeType: 'individual', scopeId: actorId,
    } });
    const before = await stateVersion();
    const operationId = randomUUID();
    const result = await folders.deleteFolder(tenantId, actorId, root.id,
      undefined, [], operationId);
    expect(result).toMatchObject({ ok: true, deletedArtifacts: 1, deletedFolders: 2 });
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.knowledgeFolder.count({ where: { tenantId,
      id: { in: [root.id, child.id] } } })).toBe(0);
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(0);
    const operationKey = `web:folder:delete:${operationId}`;
    expect(await db.eventLog.count({ where: { tenantId, operationKey,
      resourceId: { in: [root.id, child.id, artifactId] } } })).toBe(3);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey,
      action: 'folder.delete', targetId: root.id } })).toBe(1);
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'storage-cleanup', jobKey: storageKey } })).toBe(1);
    expect(await folders.deleteFolder(tenantId, actorId, root.id,
      undefined, [], operationId)).toEqual(result);
    expect(await stateVersion()).toBe(before + 1n);
  });

  it('retries folder deletion against its saved scope after the ID is reused', async () => {
    const otherUserId = randomUUID();
    await db.user.create({ data: { id: otherUserId,
      email: `${otherUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: otherUserId,
      tenantId, role: 'member' } });
    try {
      const folder = await folders.createFolder(tenantId, actorId, {
        name: `Original ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
      });
      const operationId = randomUUID();
      await folders.deleteFolder(tenantId, actorId, folder.id, undefined, [], operationId);
      await db.knowledgeFolder.create({ data: { id: folder.id, tenantId,
        name: 'Replacement', folderKind: 'docs', scopeType: 'individual',
        scopeId: otherUserId, createdBy: otherUserId } });
      expect(await folders.deleteFolder(tenantId, actorId, folder.id,
        undefined, [], operationId)).toMatchObject({ deletedFolders: 1 });
      expect(await db.knowledgeFolder.findUniqueOrThrow({ where: { id: folder.id } }))
        .toMatchObject({ name: 'Replacement', scopeId: otherUserId });
      await expect(folders.deleteFolder(tenantId, otherUserId, folder.id,
        undefined, [], operationId)).rejects.toMatchObject({ status: 403 });
    } finally {
      await db.knowledgeFolder.deleteMany({ where: { tenantId, scopeId: otherUserId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId, userId: otherUserId } });
      await db.user.delete({ where: { id: otherUserId } });
    }
  });

  it('rejects a prepared folder delete when a child is added before commit', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Prepared ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const prepared = await prepareFolderDelete({ tenantId, folderId: folder.id,
      operationKey: `web:folder:delete:${randomUUID()}`,
      principal: { kind: 'user', userId: actorId } });
    const childId = randomUUID();
    await db.knowledgeFolder.create({ data: { id: childId, tenantId,
      name: 'Late child', folderKind: 'docs', parentId: folder.id,
      scopeType: 'individual', scopeId: actorId, createdBy: actorId } });
    const before = await stateVersion();
    await expect(commitFolderDelete(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await stateVersion()).toBe(before);
    expect(await db.knowledgeFolder.count({ where: { tenantId,
      id: { in: [folder.id, childId] } } })).toBe(2);
  });

  it('rejects a folder delete prepared before membership removal', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      const folderId = randomUUID();
      await db.knowledgeFolder.create({ data: { id: folderId, tenantId,
        name: 'Former member folder', folderKind: 'docs',
        scopeType: 'individual', scopeId: formerUserId, createdBy: formerUserId } });
      const prepared = await prepareFolderDelete({ tenantId, folderId,
        operationKey: `web:folder:delete:${randomUUID()}`,
        principal: { kind: 'user', userId: formerUserId } });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      await expect(commitFolderDelete(prepared))
        .rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE' });
      expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(1);
    } finally {
      await db.knowledgeFolder.deleteMany({ where: { tenantId, scopeId: formerUserId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId, userId: formerUserId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('creates one folder, audit event, and scope version for a retried operation', async () => {
    const operationId = randomUUID();
    const input = { name: 'Release notes', folderKind: 'docs', operationId };
    const before = await stateVersion();
    const first = await folders.createFolder(tenantId, actorId, input);
    expect(await stateVersion()).toBe(before + 1n);
    const events = await db.eventLog.findMany({ where: { tenantId,
      operationKey: `web:folder:create:${operationId}` } });
    expect(events).toMatchObject([{ eventType: 'knowledge.folder_created', resourceId: first.id }]);
    const second = await folders.createFolder(tenantId, actorId, input);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.knowledgeFolder.count({ where: { tenantId, name: input.name } })).toBe(1);
  });

  it('rejects changed folder content under an operation ID', async () => {
    const operationId = randomUUID();
    const input = { name: `Same key ${randomUUID()}`, folderKind: 'docs', operationId };
    await folders.createFolder(tenantId, actorId, input);
    const before = await stateVersion();
    await expect(folders.createFolder(tenantId, actorId,
      { ...input, name: `${input.name} changed` })).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await stateVersion()).toBe(before);
  });

  it('rejects a removed member creating a private folder', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      const name = `Revoked ${randomUUID()}`;
      const before = await stateVersion();
      await expect(folders.createFolder(tenantId, formerUserId,
        { name, folderKind: 'docs', operationId: randomUUID() }))
        .rejects.toMatchObject({ status: 403 });
      expect(await stateVersion()).toBe(before);
      expect(await db.knowledgeFolder.count({ where: { tenantId, name } })).toBe(0);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('rejects a child prepared against a parent that moved scope', async () => {
    const parentId = randomUUID();
    await db.knowledgeFolder.create({ data: { id: parentId, tenantId,
      name: 'Parent', folderKind: 'docs', scopeType: 'individual', scopeId: actorId,
      createdBy: actorId } });
    const childId = randomUUID();
    const operationKey = `web:folder:create:${randomUUID()}`;
    const prepared = await prepareFolderCreate({ tenantId, folderId: childId,
      name: 'Child', folderKind: 'docs', parentId,
      scope: { scopeType: 'individual', scopeId: actorId },
      operationKey, principal: { kind: 'user', userId: actorId } });
    await db.knowledgeFolder.update({ where: { id: parentId }, data: {
      scopeType: 'org', scopeId: tenantId,
    } });
    const before = await stateVersion();
    await expect(commitFolderCreate(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await stateVersion()).toBe(before);
    expect(await db.knowledgeFolder.count({ where: { id: childId } })).toBe(0);
  });

  it('allows an active workspace member to create a project folder', async () => {
    const projectId = `project-${randomUUID()}`;
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Project docs ${randomUUID()}`, folderKind: 'docs',
      scopeType: 'project', scopeId: projectId, operationId: randomUUID(),
    });
    expect(folder).toMatchObject({ scopeType: 'project', scopeId: projectId });
    expect(await db.eventLog.findFirstOrThrow({ where: { tenantId,
      resourceType: 'folder', resourceId: folder.id } }))
      .toMatchObject({ scopeType: 'project', scopeId: projectId, kind: 'audit' });
  });

  it('renames a folder once for a retried operation', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Before ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const operationId = randomUUID();
    const input = { name: 'After', operationId };
    const before = await stateVersion();
    const first = await folders.updateFolder(tenantId, actorId, folder.id, input);
    expect(first.name).toBe('After');
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:folder:update:${operationId}`,
      eventType: 'knowledge.folder_updated', resourceId: folder.id } })).toBe(1);
    const second = await folders.updateFolder(tenantId, actorId, folder.id, input);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    await expect(folders.updateFolder(tenantId, actorId, folder.id,
      { name: 'Another name', operationId })).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await stateVersion()).toBe(before + 1n);
  });

  it('does not advance state for an unchanged folder edit', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Same ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const before = await stateVersion();
    await folders.updateFolder(tenantId, actorId, folder.id,
      { name: folder.name, operationId: randomUUID() });
    expect(await stateVersion()).toBe(before);
  });

  it('clears a folder description when the edit explicitly sends null', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Described ${randomUUID()}`, description: 'Temporary note',
      folderKind: 'docs', operationId: randomUUID(),
    });
    await folders.updateFolder(tenantId, actorId, folder.id,
      { description: null, operationId: randomUUID() });
    expect((await db.knowledgeFolder.findUniqueOrThrow({ where: { id: folder.id } })).description)
      .toBeNull();
  });

  it('rejects a folder edit prepared before another edit', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Stale ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const stale = await prepareFolderUpdate({ tenantId, folderId: folder.id,
      name: 'Stale name', operationKey: `web:folder:update:${randomUUID()}`,
      principal: { kind: 'user', userId: actorId } });
    await folders.updateFolder(tenantId, actorId, folder.id,
      { name: 'Current name', operationId: randomUUID() });
    const before = await stateVersion();
    await expect(commitFolderUpdate(stale)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await stateVersion()).toBe(before);
    expect((await db.knowledgeFolder.findUniqueOrThrow({ where: { id: folder.id } })).name)
      .toBe('Current name');
  });

  it('moves an artifact into a folder with one audit, scope bump and retry receipt', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Target ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const artifactId = randomUUID();
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Move this document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `fixture/${artifactId}`, scopeType: 'individual', scopeId: actorId,
    } });
    const operationId = randomUUID();
    const before = await stateVersion();
    await folders.moveToFolder(tenantId, actorId, artifactId, folder.id,
      undefined, [], operationId);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).toMatchObject({ folderId: folder.id });
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:folder:${operationId}`,
      eventType: 'knowledge.artifact_moved', resourceType: 'artifact',
      resourceId: artifactId } })).toBe(1);
    await folders.moveToFolder(tenantId, actorId, artifactId, folder.id,
      undefined, [], operationId);
    expect(await stateVersion()).toBe(before + 1n);
    await expect(folders.moveToFolder(tenantId, actorId, artifactId, null,
      undefined, [], operationId)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await stateVersion()).toBe(before + 1n);
  });

  it('detaches a connector artifact when a person unparents it', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Imported ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const artifactId = randomUUID();
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Imported document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `fixture/${artifactId}`, scopeType: 'individual', scopeId: actorId,
      folderId: folder.id, storedBy: `connection:${randomUUID()}`,
    } });
    const before = await stateVersion();
    await folders.moveToFolder(tenantId, actorId, artifactId, null,
      undefined, [], randomUUID());
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).toMatchObject({ folderId: null, storedBy: actorId });
  });

  it('rejects a reparent prepared before its target folder changes scope', async () => {
    const folder = await folders.createFolder(tenantId, actorId, {
      name: `Destination ${randomUUID()}`, folderKind: 'docs', operationId: randomUUID(),
    });
    const artifactId = randomUUID();
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Prepared move', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `fixture/${artifactId}`, scopeType: 'individual', scopeId: actorId,
    } });
    const prepared = await prepareArtifactReparent({ tenantId, artifactId,
      folderId: folder.id, operationKey: `web:artifact:folder:${randomUUID()}`,
      principal: { kind: 'user', userId: actorId } });
    await db.knowledgeFolder.update({ where: { id: folder.id },
      data: { scopeType: 'org', scopeId: tenantId } });
    const before = await stateVersion();
    await expect(commitArtifactReparent(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await stateVersion()).toBe(before);
    expect((await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).folderId).toBeNull();
  });

  it('rejects a removed member reparenting a private artifact', async () => {
    const formerUserId = randomUUID();
    const artifactId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      await db.artifact.create({ data: { id: artifactId, tenantId,
        name: 'Private document', artifactType: 'doc', mimeType: 'text/plain',
        storageKey: `fixture/${artifactId}`, scopeType: 'individual', scopeId: formerUserId,
      } });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      const before = await stateVersion();
      await expect(folders.moveToFolder(tenantId, formerUserId, artifactId, null,
        undefined, [], randomUUID())).rejects.toMatchObject({ status: 403 });
      expect(await stateVersion()).toBe(before);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('rejects one connection moving another connection\'s artifact', async () => {
    const connectionId = randomUUID();
    const folderId = randomUUID();
    const artifactId = randomUUID();
    await db.connection.create({ data: { id: connectionId, tenantId,
      kind: 'notion', status: 'active', credentialsEncrypted: 'fixture', createdBy: actorId,
    } });
    await db.knowledgeFolder.create({ data: { id: folderId, tenantId,
      name: 'Imported folder', folderKind: 'docs', scopeType: 'org',
      scopeId: tenantId, createdBy: actorId,
    } });
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Other connection document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `fixture/${artifactId}`, scopeType: 'org', scopeId: tenantId,
      folderId, storedBy: `connection:${randomUUID()}`,
    } });
    const principal = await resolveConnectionPrincipal(tenantId, connectionId);
    const prepared = await prepareArtifactReparent({ tenantId, artifactId,
      folderId: null, operationKey: `connector:artifact:folder:${randomUUID()}`,
      principal });
    const before = await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: {
        tenantId, scopeType: 'org', scopeId: tenantId, stateKey: 'last_event',
      },
    } });
    await expect(commitArtifactReparent(prepared))
      .rejects.toMatchObject({ code: 'CONNECTOR_OWNERSHIP_CONFLICT' });
    expect((await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).folderId).toBe(folderId);
    expect((await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: {
        tenantId, scopeType: 'org', scopeId: tenantId, stateKey: 'last_event',
      },
    } }))?.version ?? 0n).toBe(before?.version ?? 0n);
  });

  it('archives and restores an artifact with one visible boundary per transition', async () => {
    const artifactId = randomUUID();
    const service = { client: db } as PrismaService;
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Lifecycle document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `fixture/${artifactId}`, scopeType: 'individual', scopeId: actorId,
      storedBy: actorId,
    } });
    const archiveOperationId = randomUUID();
    const restoreOperationId = randomUUID();
    const before = await stateVersion();
    await archiveKnowledgeItem(service, artifactId, 'doc', tenantId,
      undefined, actorId, { operationId: archiveOperationId });
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).toMatchObject({ visibility: 'archived' });
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:archive:${archiveOperationId}`,
      eventType: 'knowledge.artifact_archived', resourceType: 'artifact',
      resourceId: artifactId } })).toBe(1);
    await archiveKnowledgeItem(service, artifactId, 'doc', tenantId,
      undefined, actorId, { operationId: archiveOperationId });
    expect(await stateVersion()).toBe(before + 1n);
    await restoreKnowledgeItem(service, artifactId, 'doc', tenantId,
      undefined, actorId, { operationId: restoreOperationId });
    expect(await stateVersion()).toBe(before + 2n);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).toMatchObject({ visibility: 'private' });
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:restore:${restoreOperationId}`,
      eventType: 'knowledge.artifact_restored', resourceType: 'artifact',
      resourceId: artifactId } })).toBe(1);
    await restoreKnowledgeItem(service, artifactId, 'doc', tenantId,
      undefined, actorId, { operationId: restoreOperationId });
    expect(await stateVersion()).toBe(before + 2n);
    await archiveKnowledgeItem(service, artifactId, 'doc', tenantId,
      undefined, actorId, { operationId: archiveOperationId });
    expect((await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: artifactId,
    } } })).visibility).toBe('private');
    expect(await stateVersion()).toBe(before + 2n);
  });
});
