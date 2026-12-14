import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { dispatchToolCall } from '../../../../mcp-server/src/index.js';
import { commitBulkDelete, prepareBulkDelete } from '@one-brain/continuity-writes';
import { archiveKnowledgeItem, bulkDeleteKnowledgeItems, createKnowledgeItem, deleteKnowledgeItem, duplicateKnowledgeItem, moveKnowledgeItem, restoreKnowledgeItem, updateKnowledgeItem } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const tenantId = `tenant-delete-retention-${randomUUID()}`;
const actorId = randomUUID();
const otherActorId = randomUUID();
const ownerId = randomUUID();
const service = { client: db } as PrismaService;

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Deletion retention fixture' } });
  await db.user.createMany({ data: [
    { id: actorId, email: `${actorId}@example.test` },
    { id: ownerId, email: `${ownerId}@example.test` },
  ] });
  await db.userTenantMembership.createMany({ data: [
    { userId: actorId, tenantId, role: 'member' },
    { userId: ownerId, tenantId, role: 'owner' },
  ] });
});

afterAll(async () => {
  await db.packetTrace.deleteMany({ where: { tenantId } });
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.vectorRecord.deleteMany({ where: { tenantId } });
  await db.fact.deleteMany({ where: { tenantId } });
  await db.decision.deleteMany({ where: { tenantId } });
  await db.task.deleteMany({ where: { tenantId } });
  await db.convention.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.knowledgeFolder.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.deleteMany({ where: { id: { in: [actorId, ownerId] } } });
  await db.tenant.deleteMany({ where: { id: tenantId } });
  await db.$disconnect();
});

describe('permanent knowledge deletion and retention', () => {
  it('rejects an unknown bulk item type instead of dropping it', async () => {
    await expect(bulkDeleteKnowledgeItems(service, [
      { id: randomUUID(), type: 'unknown-item' },
    ], tenantId, undefined, actorId, { operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 400 });
  });
  for (const type of ['decision', 'task', 'convention'] as const) {
    it(`receipts a hard ${type} delete and rejects reuse for a different target`, async () => {
      const id = randomUUID();
      const scope = { scopeType: 'individual', scopeId: actorId };
      if (type === 'decision') {
        await db.decision.create({ data: { id, tenantId, title: `Delete ${id}`, ...scope } });
      } else if (type === 'task') {
        await db.task.create({ data: { id, tenantId, title: `Delete ${id}`, ...scope } });
      } else {
        await db.convention.create({ data: { id, tenantId, key: `delete.${id}`,
          value: 'Temporary', source: 'web-ui', ...scope } });
      }
      const command = { expectedRevision: 1, operationId: randomUUID() };
      await deleteKnowledgeItem(service, id, type, tenantId, undefined, actorId, command);
      expect(await db.continuityOperation.count({ where: { tenantId,
        operationKey: `web:${type}:delete:${command.operationId}`, targetId: id } })).toBe(1);
      await deleteKnowledgeItem(service, id, type, tenantId, undefined, actorId, command);
      expect(await db.eventLog.count({ where: { tenantId, sourceRef: `${type}://${id}`,
        eventType: `knowledge.${type}_deleted` } })).toBe(1);
      await expect(deleteKnowledgeItem(service, randomUUID(), type, tenantId, undefined,
        actorId, command)).rejects.toMatchObject({ status: 409,
        response: { code: 'IDEMPOTENCY_CONFLICT' } });
      const tombstone = type === 'decision'
        ? await db.decisionRevision.findFirstOrThrow({ where: { tenantId, decisionId: id },
          orderBy: { revision: 'desc' } })
        : type === 'task'
          ? await db.taskRevision.findFirstOrThrow({ where: { tenantId, taskId: id },
            orderBy: { captureSeq: 'desc' } })
          : await db.conventionRevision.findFirstOrThrow({ where: { tenantId, conventionId: id },
            orderBy: { captureSeq: 'desc' } });
      expect(tombstone.captureKind).toBe('delete');
    });
  }

  it('rejects a former member deleting a private task', async () => {
    const formerUserId = randomUUID();
    const id = randomUUID();
    await db.user.create({ data: { id: formerUserId, email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId, tenantId,
      role: 'member' } });
    try {
      await db.task.create({ data: { id, tenantId, title: 'Former member task',
        scopeType: 'individual', scopeId: formerUserId } });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId } } });
      await expect(deleteKnowledgeItem(service, id, 'task', tenantId, undefined,
        formerUserId, { expectedRevision: 1, operationId: randomUUID() }))
        .rejects.toMatchObject({ status: 403 });
      expect(await db.task.count({ where: { tenantId, id } })).toBe(1);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('deletes a mixed record batch with one scope bump and a stable receipt', async () => {
    const decisionId = randomUUID();
    const taskId = randomUUID();
    const operationId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.decision.create({ data: { id: decisionId, tenantId, title: 'Batch decision', ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Batch task', ...scope } });
    const before = (await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    }, select: { version: true } }))?.version ?? 0n;
    const items = [
      { id: decisionId, type: 'decision', expectedRevision: 1 },
      { id: taskId, type: 'task', expectedRevision: 1 },
    ];
    const command = { operationId };
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      command)).toMatchObject({ deleted: 2 });
    const operationKey = `web:bulk-delete:${operationId}`;
    expect(await db.continuityOperation.count({ where: { tenantId,
      operationKey, action: 'bulk.delete' } })).toBe(1);
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
    const events = await db.eventLog.findMany({ where: { tenantId, operationKey,
      resourceId: { in: [decisionId, taskId] } } });
    expect(events).toHaveLength(2);
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      command)).toMatchObject({ deleted: 2 });
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
    await expect(bulkDeleteKnowledgeItems(service,
      [{ id: randomUUID(), type: 'task', expectedRevision: 1 }], tenantId, undefined,
      actorId, command)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('deletes a mixed artifact and task batch under one receipt and scope version', async () => {
    const artifactId = randomUUID();
    const taskId = randomUUID();
    const operationId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    const storageKey = `${tenantId}/artifacts/${artifactId}/source.md`;
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Bulk document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Bulk task', ...scope } });
    const before = (await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    }, select: { version: true } }))?.version ?? 0n;
    const items = [{ id: artifactId, type: 'doc' },
      { id: taskId, type: 'task', expectedRevision: 1 }];
    const command = { operationId };
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      command)).toMatchObject({ deleted: 2 });
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(0);
    expect(await db.task.count({ where: { tenantId, id: taskId } })).toBe(0);
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:bulk-delete:${operationId}`,
      resourceId: { in: [artifactId, taskId] } } })).toBe(2);
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'storage-cleanup', jobKey: storageKey } })).toBe(1);
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      command)).toMatchObject({ deleted: 2 });
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
  });

  it('deletes a folder subtree and task in one bulk receipt and scope version', async () => {
    const folderId = randomUUID();
    const artifactId = randomUUID();
    const taskId = randomUUID();
    const operationId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.knowledgeFolder.create({ data: { id: folderId, tenantId,
      name: 'Bulk folder', folderKind: 'docs', createdBy: actorId, ...scope } });
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Nested document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
      folderId, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Bulk task', ...scope } });
    const before = (await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    }, select: { version: true } }))?.version ?? 0n;
    const items = [{ id: folderId, type: 'folder' },
      { id: taskId, type: 'task', expectedRevision: 1 }];
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).toMatchObject({ deleted: 2 });
    expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(0);
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(0);
    expect(await db.task.count({ where: { tenantId, id: taskId } })).toBe(0);
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:bulk-delete:${operationId}`,
      resourceId: { in: [folderId, artifactId, taskId] } } })).toBe(3);
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).toMatchObject({ deleted: 2 });
  });

  it('keeps a selected folder intact when another bulk target is stale', async () => {
    const folderId = randomUUID();
    const taskId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.knowledgeFolder.create({ data: { id: folderId, tenantId,
      name: 'Keep folder', folderKind: 'docs', createdBy: actorId, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Keep task', ...scope } });
    await expect(bulkDeleteKnowledgeItems(service, [
      { id: folderId, type: 'folder' },
      { id: taskId, type: 'task', expectedRevision: 99 },
    ], tenantId, undefined, actorId, { operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 409 });
    expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(1);
  });

  it('deduplicates selected descendants and documents inside a selected folder', async () => {
    const rootId = randomUUID();
    const childId = randomUUID();
    const artifactId = randomUUID();
    const operationId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.knowledgeFolder.create({ data: { id: rootId, tenantId,
      name: 'Selected root', folderKind: 'docs', createdBy: actorId, ...scope } });
    await db.knowledgeFolder.create({ data: { id: childId, tenantId,
      name: 'Selected child', folderKind: 'docs', parentId: rootId,
      createdBy: actorId, ...scope } });
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Selected document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
      folderId: childId, ...scope } });
    const before = (await db.workingState.findUnique({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    }, select: { version: true } }))?.version ?? 0n;
    await bulkDeleteKnowledgeItems(service, [
      { id: rootId, type: 'folder' }, { id: childId, type: 'folder' },
      { id: artifactId, type: 'doc' },
    ], tenantId, undefined, actorId, { operationId });
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' },
    } })).version).toBe(before + 1n);
    const events = await db.eventLog.findMany({ where: { tenantId,
      operationKey: `web:bulk-delete:${operationId}`,
      resourceId: { in: [rootId, childId, artifactId] } } });
    expect(events).toHaveLength(3);
    expect(new Set(events.map((event) => event.resourceId)).size).toBe(3);
  });

  it('rolls back a folder subtree when a later bulk task changes after prepare', async () => {
    const folderId = randomUUID();
    const artifactId = randomUUID();
    const taskId = randomUUID();
    const operationKey = `web:bulk-delete:${randomUUID()}`;
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.knowledgeFolder.create({ data: { id: folderId, tenantId,
      name: 'Rollback root', folderKind: 'docs', createdBy: actorId, ...scope } });
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Rollback document', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
      folderId, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Changing task', ...scope } });
    const prepared = await prepareBulkDelete({ operationKey,
      principal: { kind: 'user', userId: actorId }, tenantIds: [tenantId],
      items: [{ kind: 'folder', id: folderId },
        { kind: 'task', id: taskId, expectedRevision: 1 }] });
    await db.task.update({ where: { tenantId_id: { tenantId, id: taskId } },
      data: { title: 'Changed task', revision: 2 } });
    await expect(commitBulkDelete(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(1);
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(1);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(0);
  });

  it('keeps a bulk artifact when a later task revision is stale', async () => {
    const artifactId = randomUUID();
    const taskId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Keep document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Keep task', ...scope } });
    await expect(bulkDeleteKnowledgeItems(service, [
      { id: artifactId, type: 'doc' },
      { id: taskId, type: 'task', expectedRevision: 99 },
    ], tenantId, undefined, actorId, { operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 409 });
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(1);
    expect(await db.task.count({ where: { tenantId, id: taskId } })).toBe(1);
  });

  it('rolls back a mixed bulk delete when an artifact changes after prepare', async () => {
    const artifactId = randomUUID();
    const taskId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Version one', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Keep task', ...scope } });
    const operationKey = `web:bulk-delete:${randomUUID()}`;
    const prepared = await prepareBulkDelete({ operationKey,
      principal: { kind: 'user', userId: actorId }, tenantIds: [tenantId],
      items: [{ kind: 'artifact', id: artifactId, artifactType: 'doc' },
        { kind: 'task', id: taskId, expectedRevision: 1 }] });
    await db.artifact.update({ where: { tenantId_id: { tenantId, id: artifactId } },
      data: { name: 'Version two' } });
    await expect(commitBulkDelete(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(1);
    expect(await db.task.count({ where: { tenantId, id: taskId } })).toBe(1);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(0);
  });

  it('rejects a missing bulk artifact without creating a receipt', async () => {
    const artifactId = randomUUID();
    const operationId = randomUUID();
    const items = [{ id: artifactId, type: 'doc' }];
    await expect(bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).rejects.toMatchObject({ status: 409 });
    expect(await db.continuityOperation.count({ where: { tenantId,
      operationKey: `web:bulk-delete:${operationId}` } })).toBe(0);
    await db.artifact.create({ data: { id: artifactId, tenantId,
      name: 'Arrived later', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
      scopeType: 'individual', scopeId: actorId } });
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).toMatchObject({ deleted: 1 });
    expect(await db.artifact.count({ where: { tenantId, id: artifactId } })).toBe(0);
  });

  it('leaves every record intact if a later bulk target has a stale revision', async () => {
    const factId = randomUUID();
    const taskId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.fact.create({ data: { id: factId, tenantId, key: `batch.${factId}`,
      valueJson: { value: 'keep' }, ...scope } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Keep task', ...scope } });
    await expect(bulkDeleteKnowledgeItems(service, [
      { id: factId, type: 'fact', expectedRevision: 1 },
      { id: taskId, type: 'task', expectedRevision: 99 },
    ], tenantId, undefined, actorId, { operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 409 });
    expect(await db.fact.count({ where: { tenantId, id: factId } })).toBe(1);
    expect(await db.task.count({ where: { tenantId, id: taskId } })).toBe(1);
  });

  it('deletes a shared id in personal and org tenants in one bulk transaction', async () => {
    const personalTenantId = `tenant-bulk-personal-${randomUUID()}`;
    const id = randomUUID();
    const operationId = randomUUID();
    await db.tenant.create({ data: { id: personalTenantId, name: 'Bulk personal fixture' } });
    await db.userTenantMembership.create({ data: { userId: ownerId, tenantId: personalTenantId,
      role: 'owner' } });
    try {
      await db.fact.create({ data: { id, tenantId, key: `org.${id}`,
        valueJson: { value: 'org' }, scopeType: 'org', scopeId: tenantId } });
      await db.fact.create({ data: { id, tenantId: personalTenantId, key: `personal.${id}`,
        valueJson: { value: 'personal' }, scopeType: 'individual', scopeId: ownerId } });
      const items = [{ id, type: 'fact', expectedRevision: 1 }];
      expect(await bulkDeleteKnowledgeItems(service, items, tenantId, personalTenantId,
        ownerId, { operationId })).toMatchObject({ deleted: 2 });
      expect(await db.fact.count({ where: { id, tenantId: { in: [tenantId, personalTenantId] } } })).toBe(0);
      expect(await db.continuityOperation.count({ where: { operationKey: `web:bulk-delete:${operationId}`,
        tenantId: { in: [tenantId, personalTenantId] }, action: 'bulk.delete' } })).toBe(2);
      expect(await bulkDeleteKnowledgeItems(service, items, tenantId, personalTenantId,
        ownerId, { operationId })).toMatchObject({ deleted: 2 });
    } finally {
      await db.eventLog.deleteMany({ where: { tenantId: personalTenantId } });
      await db.workingState.deleteMany({ where: { tenantId: personalTenantId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId: personalTenantId } });
      await db.tenant.delete({ where: { id: personalTenantId } });
    }
  });

  it('rejects a missing bulk task without creating a receipt', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    const items = [{ id, type: 'task', expectedRevision: 1 }];
    await expect(bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).rejects.toMatchObject({ status: 409 });
    expect(await db.continuityOperation.count({ where: { tenantId,
      operationKey: `web:bulk-delete:${operationId}` } })).toBe(0);
    await db.task.create({ data: { id, tenantId, title: 'Created after no-op',
      scopeType: 'individual', scopeId: actorId } });
    expect(await bulkDeleteKnowledgeItems(service, items, tenantId, undefined, actorId,
      { operationId })).toMatchObject({ deleted: 1 });
    expect(await db.task.count({ where: { tenantId, id } })).toBe(0);
  });

  it('rolls back an earlier bulk delete when a later target changes after prepare', async () => {
    const firstId = randomUUID();
    const secondId = randomUUID();
    const scope = { scopeType: 'individual', scopeId: actorId };
    await db.fact.create({ data: { id: firstId, tenantId, key: `batch.${firstId}`,
      valueJson: { value: 'first' }, ...scope } });
    await db.task.create({ data: { id: secondId, tenantId, title: 'Second', ...scope } });
    const prepared = await prepareBulkDelete({ operationKey: `web:bulk-delete:${randomUUID()}`,
      principal: { kind: 'user', userId: actorId }, tenantIds: [tenantId],
      items: [{ id: firstId, kind: 'fact', expectedRevision: 1 },
        { id: secondId, kind: 'task', expectedRevision: 1 }] });
    await db.task.update({ where: { tenantId_id: { tenantId, id: secondId } },
      data: { title: 'Second changed', revision: 2 } });
    await expect(commitBulkDelete(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await db.fact.count({ where: { tenantId, id: firstId } })).toBe(1);
    expect(await db.continuityOperation.count({ where: { tenantId,
      operationKey: prepared.operationKey } })).toBe(0);
  });

  it('rejects a prepared bulk delete after the member is removed', async () => {
    const formerUserId = randomUUID();
    const id = randomUUID();
    await db.user.create({ data: { id: formerUserId, email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId, tenantId,
      role: 'member' } });
    try {
      await db.task.create({ data: { id, tenantId, title: 'Former member bulk task',
        scopeType: 'individual', scopeId: formerUserId } });
      const prepared = await prepareBulkDelete({ operationKey: `web:bulk-delete:${randomUUID()}`,
        principal: { kind: 'user', userId: formerUserId }, tenantIds: [tenantId],
        items: [{ id, kind: 'task', expectedRevision: 1 }] });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId } } });
      await expect(commitBulkDelete(prepared)).rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE' });
      expect(await db.task.count({ where: { tenantId, id } })).toBe(1);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('versions single and bulk deletes for fresh agent state without retaining deleted content', async () => {
    const ids = { fact: randomUUID(), decision: randomUUID(), task: randomUUID(), convention: randomUUID() };
    const scope = { scopeType: 'individual' as const, scopeId: actorId };
    const before = (await db.workingState.findUnique({
      where: { tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' } },
      select: { version: true },
    }))?.version ?? 0n;
    await db.fact.create({ data: { id: ids.fact, tenantId, key: 'private.token', valueJson: { value: 'secret-delete-me' }, ...scope } });
    await db.decision.create({ data: { id: ids.decision, tenantId, title: 'Private decision', rationale: 'secret-delete-me', ...scope } });
    await db.task.create({ data: { id: ids.task, tenantId, title: 'Private task', ...scope } });
    await db.convention.create({ data: { id: ids.convention, tenantId, key: 'private.rule', value: 'secret-delete-me', source: 'fixture', ...scope } });

    const factDelete = { expectedRevision: 1, operationId: randomUUID() };
    const bulkCommand = { operationId: randomUUID() };
    await deleteKnowledgeItem(service, ids.fact, 'fact', tenantId, undefined, actorId, factDelete);
    expect(await bulkDeleteKnowledgeItems(service, [
      { id: ids.decision, type: 'decision', expectedRevision: 1 },
      { id: ids.task, type: 'task', expectedRevision: 1 },
      { id: ids.convention, type: 'convention' },
    ], tenantId, undefined, actorId, bulkCommand)).toMatchObject({ deleted: 3 });
    const after = (await db.workingState.findUniqueOrThrow({
      where: { tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' } },
      select: { version: true },
    })).version;
    expect(after).toBe(before + 2n);

    const events = await db.eventLog.findMany({
      where: { tenantId, sourceRef: { in: Object.entries(ids).map(([type, id]) => `${type}://${id}`) } },
      select: { id: true, eventType: true, sourceRef: true, resourceType: true, resourceId: true, payloadJson: true },
    });
    expect(events.map((event) => event.eventType).sort()).toEqual([
      'knowledge.convention_deleted', 'knowledge.decision_deleted', 'knowledge.fact_deleted', 'knowledge.task_deleted',
    ]);
    expect(JSON.stringify(events)).not.toContain('secret-delete-me');
    for (const [type, id] of Object.entries(ids)) {
      expect(events.find((event) => event.sourceRef === `${type}://${id}`))
        .toMatchObject({ resourceType: type, resourceId: id });
    }

    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ['owner'], scopes: ['brain.read'],
      iat: now, exp: now + 3600, jti: `delete-boundary-${ids.fact}` };
    const resume = (await dispatchToolCall({ tool: 'brain_resume_state', input: { tenantId, scope } }, undefined, { claims }))
      .output as { stateVersion: string };
    expect(resume.stateVersion).toBe(`individual:${actorId}:v${after}`);
    const diff = (await dispatchToolCall({ tool: 'brain_state_diff', input: {
      tenantId, scope, fromVersion: `individual:${actorId}:v${before}`, toVersion: `individual:${actorId}:v${after}`,
    } }, undefined, { claims })).output as { changes: Array<{ key: string }> };
    expect(diff.changes.map((change) => change.key).sort()).toEqual(events.map((event) => event.id).sort());

    await deleteKnowledgeItem(service, ids.fact, 'fact', tenantId, undefined, actorId, factDelete);
    expect((await bulkDeleteKnowledgeItems(service, [
      { id: ids.decision, type: 'decision', expectedRevision: 1 },
      { id: ids.task, type: 'task', expectedRevision: 1 },
      { id: ids.convention, type: 'convention' },
    ], tenantId, undefined, actorId, bulkCommand)).deleted).toBe(3);
    expect((await db.workingState.findUniqueOrThrow({
      where: { tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' } },
      select: { version: true },
    })).version).toBe(after);
  });

  it('retains delete revisions while removing indexed content for decisions, facts and tasks', async () => {
    const decisionId = randomUUID();
    const factId = randomUUID();
    const taskId = randomUUID();
    const privateScope = { scopeType: 'individual', scopeId: actorId };
    await db.decision.create({ data: {
      id: decisionId, tenantId, title: 'Hold replay', status: 'accepted', rationale: 'First reason', ...privateScope,
    } });
    await db.decision.update({
      where: { tenantId_id: { tenantId, id: decisionId } }, data: { rationale: 'Revised reason' },
    });
    await db.fact.create({ data: {
      id: factId, tenantId, key: 'billing.provider', valueJson: { value: 'current' }, ...privateScope,
    } });
    await db.task.create({ data: {
      id: taskId, tenantId, title: 'Review invoice', status: 'open', ...privateScope,
    } });
    for (const [sourceTable, sourceId] of [
      ['decisions', decisionId], ['facts', factId], ['tasks', taskId],
    ]) {
      await db.vectorRecord.create({ data: {
        vectorId: randomUUID(), tenantId, sourceTable, sourceId,
        chunkText: `Indexed content for ${sourceTable} ${sourceId}`,
      } });
    }
    expect(await db.decisionRevision.count({ where: { tenantId, decisionId } })).toBe(2);

    await deleteKnowledgeItem(service, decisionId, 'decision', tenantId, undefined, actorId,
      { expectedRevision: 2, operationId: randomUUID() });
    expect(await db.decisionRevision.count({ where: { tenantId, decisionId } })).toBe(3);
    expect((await db.decisionRevision.findFirstOrThrow({
      where: { tenantId, decisionId }, orderBy: { revision: 'desc' },
    })).captureKind).toBe('delete');
    expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'decisions', sourceId: decisionId } })).toBe(0);

    expect(await bulkDeleteKnowledgeItems(service, [
      { id: factId, type: 'fact', expectedRevision: 1 },
      { id: taskId, type: 'task', expectedRevision: 1 },
    ], tenantId, undefined, actorId, { operationId: randomUUID() })).toMatchObject({ deleted: 2 });
    expect(await db.vectorRecord.count({ where: { tenantId } })).toBe(0);
    expect((await db.factRevision.findFirstOrThrow({
      where: { tenantId, factId }, orderBy: { captureSeq: 'desc' },
    })).captureKind).toBe('delete');
    expect((await db.taskRevision.findFirstOrThrow({
      where: { tenantId, taskId }, orderBy: { captureSeq: 'desc' },
    })).captureKind).toBe('delete');
  });

  it('does not remove another actor’s private row or vector through a guessed ID', async () => {
    const id = randomUUID();
    await db.decision.create({ data: {
      id, tenantId, title: 'Private decision', status: 'accepted', rationale: 'Owner only',
      scopeType: 'individual', scopeId: actorId,
    } });
    await db.vectorRecord.create({ data: {
      vectorId: randomUUID(), tenantId, sourceTable: 'decisions', sourceId: id, chunkText: 'Owner only',
    } });
    await expect(deleteKnowledgeItem(service, id, 'decision', tenantId, undefined,
      otherActorId)).rejects.toMatchObject({ status: 404 });
    expect(await db.decision.count({ where: { tenantId, id } })).toBe(1);
    expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'decisions', sourceId: id } })).toBe(1);
  });

  it('rejects member mutations of org knowledge while allowing their own private facts', async () => {
    const orgId = randomUUID();
    await db.fact.create({ data: {
      id: orgId, tenantId, key: 'org.policy', valueJson: { value: 'original' },
      scopeType: 'org', scopeId: tenantId,
    } });
    const denied = [
      () => updateKnowledgeItem(service, orgId, 'fact', tenantId, { operationId: randomUUID(), title: 'Changed' }, undefined, undefined, actorId),
      () => archiveKnowledgeItem(service, orgId, 'fact', tenantId, undefined, actorId,
        { expectedRevision: 1, operationId: randomUUID() }),
      () => restoreKnowledgeItem(service, orgId, 'fact', tenantId, undefined, actorId,
        { expectedRevision: 1, operationId: randomUUID() }),
      () => deleteKnowledgeItem(service, orgId, 'fact', tenantId, undefined, actorId,
        { expectedRevision: 1, operationId: randomUUID() }),
      () => bulkDeleteKnowledgeItems(service, [{ id: orgId, type: 'fact', expectedRevision: 1 }],
        tenantId, undefined, actorId, { operationId: randomUUID() }),
      () => duplicateKnowledgeItem(service, orgId, 'fact', tenantId, actorId, undefined, randomUUID()),
      () => moveKnowledgeItem(service, orgId, 'fact', tenantId, actorId, 'individual', actorId,
        undefined, { expectedRevision: 1, operationId: randomUUID() }),
      () => createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(), type: 'fact', title: 'Illegal org fact', scopeType: 'org', scopeId: tenantId }),
    ];
    for (const mutate of denied) await expect(mutate()).rejects.toMatchObject({ status: 403 });
    expect(await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: orgId } } }))
      .toMatchObject({ key: 'org.policy', validUntil: null });

    const own = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(), type: 'fact', title: 'My fact' });
    expect(own.scope).toEqual({ type: 'individual', id: actorId });
    await expect(bulkDeleteKnowledgeItems(service, [
      { id: own.id, type: 'fact' }, { id: orgId, type: 'fact' },
    ], tenantId, undefined, actorId, { operationId: randomUUID() })).rejects.toMatchObject({ status: 403 });
    expect(await db.fact.count({ where: { tenantId, id: own.id } })).toBe(1);
    await expect(moveKnowledgeItem(service, own.id, 'fact', tenantId, actorId, 'org', tenantId,
      undefined, { expectedRevision: 1, operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 403 });
    await archiveKnowledgeItem(service, own.id, 'fact', tenantId, undefined, actorId,
      { expectedRevision: 1, operationId: randomUUID() });
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: own.id } } })).validUntil).not.toBeNull();
    await updateKnowledgeItem(service, orgId, 'fact', tenantId, { title: 'Owner change',
      expectedRevision: 1, operationId: randomUUID() }, undefined, undefined, ownerId);
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: orgId } } })).key).toBe('Owner change');
  });
});
