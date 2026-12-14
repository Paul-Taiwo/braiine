import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { withContinuityClock } from '@one-brain/continuity-writes';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { FolderService } from './folders/folder.service.js';
import { archiveKnowledgeItem, deleteKnowledgeItem, moveKnowledgeItem, restoreKnowledgeItem } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const tenantId = `lifecycle-existence-${randomUUID()}`;
const ownerId = randomUUID();
const adminId = randomUUID();
const memberId = randomUUID();
const service = { client: db } as PrismaService;
const folders = new FolderService(service);
const conventionId = randomUUID();
const ids = { fact: randomUUID(), decision: randomUUID(), task: randomUUID(),
  convention: conventionId, doc: randomUUID(), folder: randomUUID() };
const types = ['fact', 'decision', 'task', 'convention', 'doc', 'folder'] as const;

async function responseOf(action: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    return { status: 200, body: await action() };
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    return { status: error.getStatus(), body: error.getResponse() };
  }
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: tenantId } });
  await db.user.createMany({ data: [
    { id: ownerId, email: `${ownerId}@example.test` },
    { id: adminId, email: `${adminId}@example.test` },
    { id: memberId, email: `${memberId}@example.test` },
  ] });
  await db.userTenantMembership.createMany({ data: [
    { tenantId, userId: ownerId, role: 'owner' },
    { tenantId, userId: adminId, role: 'admin' },
    { tenantId, userId: memberId, role: 'member' },
  ] });
  await db.convention.create({ data: { id: conventionId, tenantId,
    key: 'review.required', value: 'Yes', source: 'web-ui',
    scopeType: 'individual', scopeId: ownerId } });
  const scope = { scopeType: 'individual', scopeId: ownerId };
  await db.fact.create({ data: { id: ids.fact, tenantId,
    key: 'private.fact', valueJson: { value: true }, ...scope } });
  await db.decision.create({ data: { id: ids.decision, tenantId,
    title: 'Private decision', ...scope } });
  await db.task.create({ data: { id: ids.task, tenantId,
    title: 'Private task', ...scope } });
  await db.knowledgeFolder.create({ data: { id: ids.folder, tenantId,
    name: 'Private folder', folderKind: 'docs', createdBy: ownerId, ...scope } });
  await db.artifact.create({ data: { id: ids.doc, tenantId,
    name: 'Private document', artifactType: 'doc', mimeType: 'text/plain',
    storageKey: `${tenantId}/private-document`, folderId: ids.folder, ...scope } });
});

afterAll(async () => {
  await db.continuityOperation.deleteMany({ where: { tenantId } });
  await db.continuityOutbox.deleteMany({ where: { tenantId } });
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingStateRevision.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.vectorRecord.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.knowledgeFolder.deleteMany({ where: { tenantId } });
  await db.fact.deleteMany({ where: { tenantId } });
  await db.decision.deleteMany({ where: { tenantId } });
  await db.task.deleteMany({ where: { tenantId } });
  await db.convention.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.tenant.delete({ where: { id: tenantId } });
  await db.user.deleteMany({ where: { id: { in: [ownerId, adminId, memberId] } } });
  await db.$disconnect();
});

describe('knowledge lifecycle existence privacy', () => {
  it('returns the same 404 body for restoring a missing or private convention', async () => {
    const command = () => ({ operationId: randomUUID() });
    const missing = await responseOf(() => restoreKnowledgeItem(service, randomUUID(),
      'convention', tenantId, undefined, memberId, command()));
    const privateItem = await responseOf(() => restoreKnowledgeItem(service, conventionId,
      'convention', tenantId, undefined, memberId, command()));
    expect(missing).toEqual({ status: 404, body: {
      message: 'Knowledge item not found', error: 'Not Found', statusCode: 404,
    } });
    expect(privateItem).toEqual(missing);
  });

  it('returns the same 404 body for archiving a missing or private item of every type', async () => {
    for (const type of types) {
      const command = () => ({ expectedRevision: 1, operationId: randomUUID() });
      const missing = await responseOf(() => archiveKnowledgeItem(service, randomUUID(),
        type, tenantId, undefined, memberId, command()));
      const privateItem = await responseOf(() => archiveKnowledgeItem(service, ids[type],
        type, tenantId, undefined, memberId, command()));
      expect(missing, type).toEqual({ status: 404, body: {
        message: 'Knowledge item not found', error: 'Not Found', statusCode: 404,
      } });
      expect(privateItem, type).toEqual(missing);
    }
  });

  it('returns the same 404 body for restoring a missing or private item of every type', async () => {
    for (const type of types) {
      const command = () => ({ expectedRevision: 1, operationId: randomUUID() });
      const missing = await responseOf(() => restoreKnowledgeItem(service, randomUUID(),
        type, tenantId, undefined, memberId, command()));
      const privateItem = await responseOf(() => restoreKnowledgeItem(service, ids[type],
        type, tenantId, undefined, memberId, command()));
      expect(missing, type).toEqual({ status: 404, body: {
        message: 'Knowledge item not found', error: 'Not Found', statusCode: 404,
      } });
      expect(privateItem, type).toEqual(missing);
    }
  });

  it('returns the same 404 body for deleting a missing or private item of every type', async () => {
    for (const type of types) {
      const remove = (id: string) => type === 'folder'
        ? folders.deleteFolder(tenantId, memberId, id, undefined, ['member'], randomUUID())
        : deleteKnowledgeItem(service, id, type, tenantId, undefined, memberId,
          { expectedRevision: 1, operationId: randomUUID() });
      const missing = await responseOf(() => remove(randomUUID()));
      const privateItem = await responseOf(() => remove(ids[type]));
      expect(missing, type).toEqual({ status: 404, body: {
        message: 'Knowledge item not found', error: 'Not Found', statusCode: 404,
      } });
      expect(privateItem, type).toEqual(missing);
    }
  });

  it('returns the same 404 body on the generic folder delete route', async () => {
    const command = () => ({ operationId: randomUUID() });
    const missing = await responseOf(() => deleteKnowledgeItem(service, randomUUID(),
      'folder', tenantId, undefined, memberId, command()));
    const privateItem = await responseOf(() => deleteKnowledgeItem(service, ids.folder,
      'folder', tenantId, undefined, memberId, command()));
    expect(missing).toEqual({ status: 404, body: {
      message: 'Knowledge item not found', error: 'Not Found', statusCode: 404,
    } });
    expect(privateItem).toEqual(missing);
  });

  it('rejects folder archive and restore instead of reporting a no-op success', async () => {
    for (const action of [archiveKnowledgeItem, restoreKnowledgeItem]) {
      const result = await responseOf(() => action(service, ids.folder, 'folder',
        tenantId, undefined, ownerId, { operationId: randomUUID() }));
      expect(result.status).toBe(400);
    }
  });

  it('replays an archive receipt after the item is deleted', async () => {
    const id = randomUUID();
    await db.convention.create({ data: { id, tenantId, key: `archive.${id}`,
      value: 'Yes', source: 'web-ui', scopeType: 'individual', scopeId: ownerId } });
    const archiveCommand = { operationId: randomUUID() };
    await archiveKnowledgeItem(service, id, 'convention', tenantId, undefined,
      ownerId, archiveCommand);
    await deleteKnowledgeItem(service, id, 'convention', tenantId, undefined,
      ownerId, { operationId: randomUUID() });
    expect(await responseOf(() => archiveKnowledgeItem(service, id, 'convention',
      tenantId, undefined, ownerId, archiveCommand))).toEqual({ status: 200, body: { ok: true } });
  });

  it('replays a no-op convention archive after an archived convention moves across scopes', async () => {
    const id = randomUUID();
    await db.convention.create({ data: { id, tenantId, key: `moved.${id}`,
      value: 'Yes', source: 'web-ui', scopeType: 'org', scopeId: tenantId } });
    await archiveKnowledgeItem(service, id, 'convention', tenantId, undefined,
      ownerId, { operationId: randomUUID() });
    await moveKnowledgeItem(service, id, 'convention', tenantId, ownerId,
      'individual', ownerId, undefined, { operationId: randomUUID() });
    await moveKnowledgeItem(service, id, 'convention', tenantId, ownerId,
      'org', tenantId, undefined, { operationId: randomUUID() });
    const archiveAt = new Date(Date.now() + 20_000);
    await db.eventLog.create({ data: { id: randomUUID(), tenantId,
      scopeType: 'individual', scopeId: ownerId,
      eventType: 'knowledge.convention_transferred',
      sourceRef: `convention://${id}`, payloadJson: { id },
      idempotencyKey: randomUUID(), createdAt: new Date(archiveAt.getTime() - 1_000) } });
    const command = { operationId: randomUUID() };
    const archive = () => withContinuityClock(() => archiveAt,
      () => archiveKnowledgeItem(service, id, 'convention', tenantId, undefined, adminId, command));
    expect(await responseOf(archive)).toEqual({ status: 200, body: { ok: true } });
    expect(await responseOf(archive)).toEqual({ status: 200, body: { ok: true } });
  });

  it('replays archive and restore receipts for each lifecycle record type after removal', async () => {
    for (const type of ['fact', 'decision', 'task', 'convention', 'doc'] as const) {
      const id = randomUUID();
      const scope = { scopeType: 'individual', scopeId: ownerId };
      if (type === 'fact') await db.fact.create({ data: { id, tenantId,
        key: `replay.${id}`, valueJson: { value: true }, ...scope } });
      if (type === 'decision') await db.decision.create({ data: { id, tenantId,
        title: `Replay ${id}`, ...scope } });
      if (type === 'task') await db.task.create({ data: { id, tenantId,
        title: `Replay ${id}`, ...scope } });
      if (type === 'convention') await db.convention.create({ data: { id, tenantId,
        key: `replay.${id}`, value: 'Yes', source: 'web-ui', ...scope } });
      if (type === 'doc') await db.artifact.create({ data: { id, tenantId,
        name: `Replay ${id}`, artifactType: 'doc', mimeType: 'text/plain',
        storageKey: `${tenantId}/${id}`, ...scope } });
      const archiveCommand = { expectedRevision: 1, operationId: randomUUID() };
      const restoreCommand = { expectedRevision: 2, operationId: randomUUID() };
      await archiveKnowledgeItem(service, id, type, tenantId, undefined, ownerId, archiveCommand);
      await restoreKnowledgeItem(service, id, type, tenantId, undefined, ownerId, restoreCommand);
      if (type === 'fact') await db.fact.delete({ where: { tenantId_id: { tenantId, id } } });
      if (type === 'decision') await db.decision.delete({ where: { tenantId_id: { tenantId, id } } });
      if (type === 'task') await db.task.delete({ where: { tenantId_id: { tenantId, id } } });
      if (type === 'convention') await db.convention.delete({ where: { id } });
      if (type === 'doc') await db.artifact.delete({ where: { tenantId_id: { tenantId, id } } });
      expect(await responseOf(() => archiveKnowledgeItem(service, id, type,
        tenantId, undefined, ownerId, archiveCommand)), `${type} archive`)
        .toEqual({ status: 200, body: { ok: true } });
      expect(await responseOf(() => restoreKnowledgeItem(service, id, type,
        tenantId, undefined, ownerId, restoreCommand)), `${type} restore`)
        .toEqual({ status: 200, body: { ok: true } });
    }
  });

  it('does not expose another user’s deleted convention through its receipt', async () => {
    const id = randomUUID();
    await db.convention.create({ data: { id, tenantId, key: `deleted.${id}`,
      value: 'Yes', source: 'web-ui', scopeType: 'individual', scopeId: ownerId } });
    const command = { operationId: randomUUID() };
    await deleteKnowledgeItem(service, id, 'convention', tenantId, undefined, ownerId, command);
    const deleted = await responseOf(() => deleteKnowledgeItem(service, id, 'convention',
      tenantId, undefined, memberId, command));
    const missing = await responseOf(() => deleteKnowledgeItem(service, randomUUID(),
      'convention', tenantId, undefined, memberId, { operationId: randomUUID() }));
    expect(deleted).toEqual(missing);
    expect(deleted.status).toBe(404);
  });

  it('does not expose another user’s deleted folder through its receipt', async () => {
    const id = randomUUID();
    await db.knowledgeFolder.create({ data: { id, tenantId, name: `Deleted ${id}`,
      folderKind: 'docs', createdBy: ownerId,
      scopeType: 'individual', scopeId: ownerId } });
    const operationId = randomUUID();
    await folders.deleteFolder(tenantId, ownerId, id, undefined, ['owner'], operationId);
    const deleted = await responseOf(() => folders.deleteFolder(tenantId, memberId,
      id, undefined, ['member'], operationId));
    const missing = await responseOf(() => folders.deleteFolder(tenantId, memberId,
      randomUUID(), undefined, ['member'], randomUUID()));
    expect(deleted).toEqual(missing);
    expect(deleted.status).toBe(404);
  });

  it('does not replay a lifecycle receipt after membership is removed', async () => {
    const id = randomUUID();
    await db.convention.create({ data: { id, tenantId, key: `membership.${id}`,
      value: 'Yes', source: 'web-ui', scopeType: 'individual', scopeId: ownerId } });
    const command = { operationId: randomUUID() };
    await archiveKnowledgeItem(service, id, 'convention', tenantId, undefined, ownerId, command);
    await db.userTenantMembership.delete({ where: { userId_tenantId: {
      userId: ownerId, tenantId,
    } } });
    try {
      const retry = await responseOf(() => archiveKnowledgeItem(service, id,
        'convention', tenantId, undefined, ownerId, command));
      expect(retry.status).toBe(403);
    } finally {
      await db.userTenantMembership.create({ data: { userId: ownerId, tenantId, role: 'owner' } });
    }
  });

  it('does not replay an org lifecycle receipt after an owner becomes a member', async () => {
    const id = randomUUID();
    await db.convention.create({ data: { id, tenantId, key: `role.${id}`,
      value: 'Yes', source: 'web-ui', scopeType: 'org', scopeId: tenantId } });
    const command = { operationId: randomUUID() };
    await archiveKnowledgeItem(service, id, 'convention', tenantId, undefined, ownerId, command);
    await db.userTenantMembership.update({ where: { userId_tenantId: {
      userId: ownerId, tenantId,
    } }, data: { role: 'member' } });
    try {
      const retry = await responseOf(() => archiveKnowledgeItem(service, id,
        'convention', tenantId, undefined, ownerId, command));
      expect(retry.status).toBe(403);
    } finally {
      await db.userTenantMembership.update({ where: { userId_tenantId: {
        userId: ownerId, tenantId,
      } }, data: { role: 'owner' } });
    }
  });
});
