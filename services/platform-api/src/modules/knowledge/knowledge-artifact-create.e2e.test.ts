import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@one-brain/storage', () => {
  const objects = new Map<string, string>();
  return {
    putObject: vi.fn(async (key: string, content: Buffer | string) => {
      objects.set(key, content.toString());
    }),
    getObject: vi.fn(async (key: string) => {
      const body = objects.get(key);
      if (body === undefined) throw new Error('Object not found');
      return { body, contentType: 'text/plain' };
    }),
    getObjectBuffer: vi.fn(async (key: string) => {
      const body = objects.get(key);
      if (body === undefined) throw new Error('Object not found');
      return { body: Buffer.from(body), contentType: 'text/plain' };
    }),
    deleteObject: vi.fn(async (key: string) => { objects.delete(key); }),
  };
});

vi.mock('./index-enqueuer.js', () => ({
  enqueueArtifactIndexJob: vi.fn(async () => {}),
}));

import { PrismaClient } from '@prisma/client';
import { commitArtifactCreate, commitArtifactDuplicate, dispatchArtifactOutbox,
  prepareArtifactCreate, prepareArtifactDuplicate,
  queueArtifactStorageCleanup,
  releaseArtifactStorageCleanup } from '@one-brain/continuity-writes';
import { processArtifactIndexJob } from '@one-brain/ingest-service';
import { deleteObject, getObject, putObject } from '@one-brain/storage';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { createKnowledgeItem, deleteKnowledgeItem, duplicateKnowledgeItem,
  updateKnowledgeItem } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const service = { client: db } as PrismaService;
const tenantId = `artifact-create-${randomUUID()}`;
const actorId = randomUUID();
const enqueueIndex = async () => {};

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
  await db.tenant.create({ data: { id: tenantId, name: tenantId } });
  await db.user.create({ data: { id: actorId, email: `${actorId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
});

afterAll(async () => {
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.vectorRecord.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.delete({ where: { id: actorId } });
  await db.tenant.delete({ where: { id: tenantId } });
  await db.$disconnect();
});

describe('web artifact creation continuity', () => {
  it('duplicates a document once with an audit, scope version and stable retry', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Original document', content: 'Source content',
      operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const before = await stateVersion();
    const operationId = randomUUID();
    const first = await duplicateKnowledgeItem(service, source.id, 'doc', tenantId,
      actorId, undefined, operationId);
    const second = await duplicateKnowledgeItem(service, source.id, 'doc', tenantId,
      actorId, undefined, operationId);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:duplicate:${operationId}`,
      resourceType: 'artifact', resourceId: first.id } })).toBe(1);
    expect(await db.continuityOperation.count({ where: { tenantId,
      action: 'artifact.duplicate', targetId: first.id } })).toBe(1);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: first.id,
    } } })).toMatchObject({ scopeType: 'individual', scopeId: actorId,
      visibility: 'private', storedBy: actorId });
    const copy = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: first.id,
    } } });
    await processArtifactIndexJob({ data: { tenantId, artifactId: first.id,
      storageKey: copy.storageKey } });
    expect((await db.vectorRecord.findMany({ where: { tenantId,
      sourceTable: 'artifacts', sourceId: { startsWith: `${first.id}:chunk:` },
    } })).map((row) => row.chunkText)).toContain('Source content');
    await db.artifact.delete({ where: { tenantId_id: { tenantId, id: source.id } } });
    expect((await duplicateKnowledgeItem(service, source.id, 'doc', tenantId,
      actorId, undefined, operationId)).id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    await db.userTenantMembership.delete({ where: { userId_tenantId: {
      userId: actorId, tenantId,
    } } });
    try {
      await expect(duplicateKnowledgeItem(service, source.id, 'doc', tenantId,
        actorId, undefined, operationId)).rejects.toMatchObject({ status: 403 });
    } finally {
      await db.userTenantMembership.create({ data: { userId: actorId,
        tenantId, role: 'owner' } });
    }
    const other = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Different source', content: 'Other content',
      operationId: randomUUID(),
    }, undefined, enqueueIndex);
    await expect(duplicateKnowledgeItem(service, other.id, 'doc', tenantId,
      actorId, undefined, operationId)).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  });

  it('rejects an artifact copy prepared before its source changes', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Copy source', content: 'Old content',
      operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const sourceRow = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: source.id,
    } } });
    const copyId = randomUUID();
    const operationKey = `web:artifact:duplicate:${randomUUID()}`;
    const principal = { kind: 'user' as const, userId: actorId };
    const prepared = await prepareArtifactDuplicate({ tenantId,
      sourceArtifactId: source.id, artifactId: copyId, artifactType: 'doc',
      operationKey, principal });
    const created = await prepareArtifactCreate({ tenantId,
      artifactId: copyId, name: `${sourceRow.name} (copy)`,
      description: sourceRow.description, artifactType: 'doc',
      mimeType: sourceRow.mimeType, storageKey: `${tenantId}/artifacts/${copyId}/revisions/stale`,
      contentHash: createHash('sha256').update('Old content').digest('hex'),
      sizeBytes: 11, visibility: 'private',
      scope: { scopeType: 'individual', scopeId: actorId },
      parsedMeta: {}, storedBy: actorId, folderId: null, path: null,
      shouldIndex: false, operationKey: `${operationKey}:create`, principal });
    await updateKnowledgeItem(service, source.id, 'doc', tenantId,
      { title: 'Changed source', operationId: randomUUID() },
      undefined, undefined, actorId);
    const before = await stateVersion();
    await expect(commitArtifactDuplicate(prepared, created))
      .rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await db.artifact.count({ where: { tenantId, id: copyId } })).toBe(0);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(0);
    expect(await stateVersion()).toBe(before);
  });

  it('creates one artifact and version for an identical retried operation', async () => {
    const operationId = randomUUID();
    const input = { type: 'doc', title: 'Release notes', content: 'Initial content', operationId };
    const before = await stateVersion();
    const first = await createKnowledgeItem(service, tenantId, actorId, input,
      undefined, enqueueIndex);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:create:${operationId}`,
      eventType: 'knowledge.artifact_created', resourceType: 'artifact',
      resourceId: first.id } })).toBe(1);
    const second = await createKnowledgeItem(service, tenantId, actorId, input,
      undefined, enqueueIndex);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.artifact.count({ where: { tenantId, name: input.title } })).toBe(1);
  });

  it('does not create a row or object when its folder is outside the scope', async () => {
    const operationId = randomUUID();
    const before = await stateVersion();
    await expect(createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Rejected folder', content: 'Do not store',
      folderId: randomUUID(), operationId,
    }, undefined, enqueueIndex)).rejects.toThrow();
    expect(await stateVersion()).toBe(before);
    expect(await db.artifact.count({ where: { tenantId, name: 'Rejected folder' } })).toBe(0);
  });

  it('keeps the first object when an operation ID is reused with changed content', async () => {
    const operationId = randomUUID();
    const input = { type: 'doc', title: 'Stable document', content: 'First content', operationId };
    const first = await createKnowledgeItem(service, tenantId, actorId, input,
      undefined, enqueueIndex);
    const original = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: first.id,
    } } });
    await expect(createKnowledgeItem(service, tenantId, actorId,
      { ...input, content: 'Changed content' }, undefined, enqueueIndex))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await getObject(original.storageKey)).body).toBe('First content');
    expect(await db.artifact.count({ where: { tenantId, name: input.title } })).toBe(1);
  });

  it('replays pending object cleanup and never deletes a referenced object', async () => {
    const abandonedKey = `${tenantId}/artifacts/abandoned/${randomUUID()}`;
    const retainedKey = `${tenantId}/artifacts/retained/${randomUUID()}`;
    await queueArtifactStorageCleanup(tenantId, abandonedKey);
    await putObject(abandonedKey, 'Uncommitted content', 'text/plain');
    await releaseArtifactStorageCleanup(tenantId, abandonedKey);
    await queueArtifactStorageCleanup(tenantId, retainedKey);
    await putObject(retainedKey, 'Committed content', 'text/plain');
    const retainedId = randomUUID();
    await db.artifact.create({ data: { id: retainedId, tenantId,
      name: 'Retained object', artifactType: 'doc', mimeType: 'text/plain',
      storageKey: retainedKey, scopeType: 'individual', scopeId: actorId,
    } });
    await releaseArtifactStorageCleanup(tenantId, retainedKey);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex, deleteObject });
    await expect(getObject(abandonedKey)).rejects.toThrow('Object not found');
    await expect(getObject(retainedKey)).resolves.toMatchObject({ body: 'Committed content' });
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'storage-cleanup', jobKey: { in: [abandonedKey, retainedKey] },
      status: 'sent' } })).toBe(2);
  });

  it('creates an explicitly shared document in the org scope', async () => {
    const operationId = randomUUID();
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Team document', content: 'Shared guidance',
      scopeType: 'org', operationId,
    }, undefined, enqueueIndex);
    const artifact = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    expect(artifact).toMatchObject({ scopeType: 'org', scopeId: tenantId,
      visibility: 'org' });
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:create:${operationId}`,
      scopeType: 'org', scopeId: tenantId, resourceId: created.id } })).toBe(1);
  });

  it('rejects an org document with a user ID as its scope ID', async () => {
    await expect(createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Wrong org scope', content: 'Should not exist',
      scopeType: 'org', scopeId: actorId, operationId: randomUUID(),
    }, undefined, enqueueIndex)).rejects.toMatchObject({ status: 400 });
    expect(await db.artifact.count({ where: { tenantId, name: 'Wrong org scope' } })).toBe(0);
  });

  it('replays a pending index request after the artifact transaction commits', async () => {
    const artifactId = randomUUID();
    const storageKey = `${tenantId}/artifacts/${artifactId}/revisions/${randomUUID()}`;
    const content = 'Index after commit';
    await queueArtifactStorageCleanup(tenantId, storageKey);
    await putObject(storageKey, content, 'text/plain');
    await commitArtifactCreate(await prepareArtifactCreate({
      tenantId, artifactId, name: 'Queued document', artifactType: 'doc',
      mimeType: 'text/plain', storageKey,
      contentHash: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content), visibility: 'private',
      scope: { scopeType: 'individual', scopeId: actorId },
      parsedMeta: {}, storedBy: actorId, shouldIndex: true,
      operationKey: `web:artifact:create:${randomUUID()}`,
      principal: { kind: 'user', userId: actorId },
    }));
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'artifact-index', jobKey: { startsWith: `${artifactId}:` },
      status: 'pending' } })).toBe(1);
    const jobs: string[] = [];
    await dispatchArtifactOutbox({ tenantId,
      enqueueIndex: async (_tenantId, id) => { jobs.push(id); }, deleteObject });
    expect(jobs).toEqual([artifactId]);
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'artifact-index', jobKey: { startsWith: `${artifactId}:` },
      status: 'sent' } })).toBe(1);
  });

  it('updates document content once with an audit, version, retry receipt and old-object cleanup', async () => {
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Editable document', content: 'Before', operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const original = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    const before = await stateVersion();
    const operationId = randomUUID();
    const input = { content: 'After', operationId };
    await updateKnowledgeItem(service, created.id, 'doc', tenantId, input,
      undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 1n);
    const updated = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    expect(updated.storageKey).not.toBe(original.storageKey);
    expect((await getObject(updated.storageKey)).body).toBe('After');
    await expect(getObject(original.storageKey)).rejects.toThrow('Object not found');
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:update:${operationId}`,
      eventType: 'knowledge.artifact_updated', resourceType: 'artifact',
      resourceId: created.id } })).toBe(1);
    await updateKnowledgeItem(service, created.id, 'doc', tenantId, input,
      undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 1n);
    expect((await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } })).storageKey).toBe(updated.storageKey);
  });

  it('rejects changed content under the same artifact-update operation ID', async () => {
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Update conflict', content: 'Original', operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const operationId = randomUUID();
    await updateKnowledgeItem(service, created.id, 'doc', tenantId,
      { content: 'Accepted', operationId }, undefined, undefined, actorId);
    const accepted = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    const before = await stateVersion();
    await expect(updateKnowledgeItem(service, created.id, 'doc', tenantId,
      { content: 'Rejected', operationId }, undefined, undefined, actorId))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await stateVersion()).toBe(before);
    expect((await getObject(accepted.storageKey)).body).toBe('Accepted');
  });

  it('renames a document without replacing its object or queueing another index', async () => {
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Old name', content: 'Same object', operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const original = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    const before = await stateVersion();
    const operationId = randomUUID();
    await updateKnowledgeItem(service, created.id, 'doc', tenantId,
      { title: 'New name', operationId }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 1n);
    const updated = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    expect(updated).toMatchObject({ name: 'New name', storageKey: original.storageKey });
    expect((await getObject(original.storageKey)).body).toBe('Same object');
    expect(await db.continuityOutbox.count({ where: { tenantId,
      queueName: 'artifact-index', jobKey: { startsWith: `${created.id}:` } } })).toBe(1);
  });

  it('deletes an artifact with one audit, version, receipt and durable object cleanup', async () => {
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Delete this document', content: 'Remove me',
      operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const artifact = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    const operationId = randomUUID();
    const command = { operationId };
    const before = await stateVersion();
    await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
      undefined, actorId, command);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.artifact.count({ where: { tenantId, id: created.id } })).toBe(0);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:artifact:delete:${operationId}`,
      eventType: 'knowledge.artifact_deleted', resourceType: 'artifact',
      resourceId: created.id } })).toBe(1);
    await expect(getObject(artifact.storageKey)).rejects.toThrow('Object not found');
    await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
      undefined, actorId, command);
    expect(await stateVersion()).toBe(before + 1n);
  });

  it('rejects reusing an artifact-delete operation ID for another document', async () => {
    const first = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'First deletion', content: 'One', operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const second = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Second deletion', content: 'Two', operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const operationId = randomUUID();
    await deleteKnowledgeItem(service, first.id, 'doc', tenantId,
      undefined, actorId, { operationId });
    await expect(deleteKnowledgeItem(service, second.id, 'doc', tenantId,
      undefined, actorId, { operationId }))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await db.artifact.count({ where: { tenantId, id: second.id } })).toBe(1);
  });

  it('rejects a deleted artifact retry after the actor loses membership', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      const created = await createKnowledgeItem(service, tenantId, formerUserId, {
        type: 'doc', title: 'Former member document', content: 'Private',
        operationId: randomUUID(),
      }, undefined, enqueueIndex);
      const command = { operationId: randomUUID() };
      await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
        undefined, formerUserId, command);
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      await expect(deleteKnowledgeItem(service, created.id, 'doc', tenantId,
        undefined, formerUserId, command))
        .rejects.toMatchObject({ status: 403 });
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('retries artifact deletion against its saved scope after the ID is reused', async () => {
    const otherUserId = randomUUID();
    await db.user.create({ data: { id: otherUserId,
      email: `${otherUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: otherUserId,
      tenantId, role: 'member' } });
    try {
      const created = await createKnowledgeItem(service, tenantId, actorId, {
        type: 'doc', title: 'Original document', content: 'Original',
        operationId: randomUUID(),
      }, undefined, enqueueIndex);
      const command = { operationId: randomUUID() };
      await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
        undefined, actorId, command);
      await db.artifact.create({ data: { id: created.id, tenantId,
        name: 'Replacement document', artifactType: 'doc', mimeType: 'text/plain',
        storageKey: `${tenantId}/artifacts/${created.id}/replacement.md`,
        scopeType: 'individual', scopeId: otherUserId } });
      await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
        undefined, actorId, command);
      expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: created.id,
      } } })).toMatchObject({ name: 'Replacement document', scopeId: otherUserId });
      await expect(deleteKnowledgeItem(service, created.id, 'doc', tenantId,
        undefined, otherUserId, command)).rejects.toMatchObject({ status: 403 });
    } finally {
      await db.artifact.deleteMany({ where: { tenantId, scopeId: otherUserId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId, userId: otherUserId } });
      await db.user.delete({ where: { id: otherUserId } });
    }
  });

  it('retries failed object deletion from the outbox after the row is gone', async () => {
    const created = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'doc', title: 'Cleanup retry document', content: 'Cleanup later',
      operationId: randomUUID(),
    }, undefined, enqueueIndex);
    const artifact = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: created.id,
    } } });
    vi.mocked(deleteObject).mockRejectedValueOnce(new Error('Storage unavailable'));
    await deleteKnowledgeItem(service, created.id, 'doc', tenantId,
      undefined, actorId, { operationId: randomUUID() });
    expect(await db.artifact.count({ where: { tenantId, id: created.id } })).toBe(0);
    expect((await getObject(artifact.storageKey)).body).toBe('Cleanup later');
    expect(await db.continuityOutbox.findUniqueOrThrow({ where: {
      tenantId_queueName_jobKey: { tenantId,
        queueName: 'storage-cleanup', jobKey: artifact.storageKey },
    } })).toMatchObject({ status: 'pending', attempts: 1 });
    await releaseArtifactStorageCleanup(tenantId, artifact.storageKey);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex, deleteObject });
    await expect(getObject(artifact.storageKey)).rejects.toThrow('Object not found');
  });
});
