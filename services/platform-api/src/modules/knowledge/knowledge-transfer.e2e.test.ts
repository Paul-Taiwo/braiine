import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@one-brain/storage', () => {
  const objects = new Map<string, Buffer>();
  return {
    putObject: vi.fn(async (key: string, body: Buffer | string) => {
      objects.set(key, Buffer.from(body));
    }),
    getObjectBuffer: vi.fn(async (key: string) => ({
      body: objects.get(key) ?? Buffer.alloc(0), contentType: 'text/markdown',
    })),
    getObject: vi.fn(async (key: string) => ({
      body: objects.get(key)?.toString() ?? '', contentType: 'text/markdown',
    })),
    deleteObject: vi.fn(async (key: string) => { objects.delete(key); }),
  };
});
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { commitArtifactTransfer, commitTransfer, prepareArtifactTransfer,
  prepareTransfer } from '@one-brain/continuity-writes';
import { getObjectBuffer, putObject } from '@one-brain/storage';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { duplicateKnowledgeItem, moveKnowledgeItem } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const service = { client: db } as PrismaService;
const orgTenantId = `transfer-org-${randomUUID()}`;
const personalTenantId = `transfer-personal-${randomUUID()}`;
const userId = randomUUID();

async function version(tenantId: string, scopeType: string, scopeId: string): Promise<bigint> {
  return (await db.workingState.findUnique({ where: { tenantId_scopeType_scopeId_stateKey: {
    tenantId, scopeType, scopeId, stateKey: 'last_event',
  } }, select: { version: true } }))?.version ?? 0n;
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.createMany({ data: [
    { id: orgTenantId, name: 'Transfer org' },
    { id: personalTenantId, name: 'Transfer personal' },
  ] });
  await db.user.create({ data: { id: userId, email: `${userId}@example.test` } });
  await db.userTenantMembership.createMany({ data: [
    { userId, tenantId: orgTenantId, role: 'owner' },
    { userId, tenantId: personalTenantId, role: 'owner' },
  ] });
});

afterAll(async () => {
  for (const tenantId of [orgTenantId, personalTenantId]) {
    await db.eventLog.deleteMany({ where: { tenantId } });
    await db.workingState.deleteMany({ where: { tenantId } });
    await db.vectorRecord.deleteMany({ where: { tenantId } });
    await db.documentUpload.deleteMany({ where: { tenantId } });
    await db.artifact.deleteMany({ where: { tenantId } });
    await db.fact.deleteMany({ where: { tenantId } });
    await db.convention.deleteMany({ where: { tenantId } });
    await db.userTenantMembership.deleteMany({ where: { tenantId } });
    await db.tenant.delete({ where: { id: tenantId } });
  }
  await db.user.delete({ where: { id: userId } });
  await db.$disconnect();
});

describe('web continuity transfer', () => {
  it('sets projectId when moving an artifact to a project scope', async () => {
    const id = randomUUID();
    const projectId = `project-${randomUUID()}`;
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Project document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${orgTenantId}/artifacts/${id}/revisions/one`,
      scopeType: 'org', scopeId: orgTenantId, visibility: 'org' } });
    const prepared = await prepareArtifactTransfer({ fromTenantId: orgTenantId,
      toTenantId: orgTenantId, artifactId: id,
      toScope: { scopeType: 'project', scopeId: projectId },
      operationKey: `web:artifact:transfer:${randomUUID()}`,
      principal: { kind: 'user', userId } });
    await commitArtifactTransfer(prepared);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId: orgTenantId, id } } }))
      .toMatchObject({ scopeType: 'project', scopeId: projectId, projectId, visibility: 'project' });
  });

  it('keeps an archived artifact archived when transferred', async () => {
    const id = randomUUID();
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Archived document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${orgTenantId}/artifacts/${id}/revisions/one`,
      scopeType: 'org', scopeId: orgTenantId, visibility: 'archived' } });
    const prepared = await prepareArtifactTransfer({ fromTenantId: orgTenantId,
      toTenantId: orgTenantId, artifactId: id,
      toScope: { scopeType: 'individual', scopeId: userId },
      operationKey: `web:artifact:transfer:${randomUUID()}`,
      principal: { kind: 'user', userId } });
    await commitArtifactTransfer(prepared);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: { tenantId: orgTenantId, id } } }))
      .toMatchObject({ scopeType: 'individual', scopeId: userId, visibility: 'archived' });
  });
  it('moves an artifact between scopes with visibility, vector metadata, audits and retry', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Scope document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${orgTenantId}/artifacts/${id}/revisions/one`,
      scopeType: 'org', scopeId: orgTenantId, visibility: 'org', storedBy: userId } });
    await db.vectorRecord.create({ data: { vectorId: randomUUID(),
      tenantId: orgTenantId, sourceTable: 'artifacts', sourceId: `${id}:chunk:0`,
      chunkText: 'Scope document', metadataJson: { scopeType: 'org', scopeId: orgTenantId } } });
    const fromBefore = await version(orgTenantId, 'org', orgTenantId);
    const toBefore = await version(orgTenantId, 'individual', userId);
    const command = { operationId };
    await moveKnowledgeItem(service, id, 'doc', orgTenantId, userId,
      'individual', userId, undefined, command);
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: orgTenantId, id,
    } } })).toMatchObject({ scopeType: 'individual', scopeId: userId,
      visibility: 'private' });
    expect(await db.vectorRecord.findFirstOrThrow({ where: { tenantId: orgTenantId,
      sourceTable: 'artifacts', sourceId: `${id}:chunk:0`,
    } })).toMatchObject({ metadataJson: { scopeType: 'individual', scopeId: userId } });
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(fromBefore + 1n);
    expect(await version(orgTenantId, 'individual', userId)).toBe(toBefore + 1n);
    expect(await db.eventLog.count({ where: { tenantId: orgTenantId,
      operationKey: `web:artifact:transfer:${operationId}`, resourceId: id } })).toBe(2);
    await moveKnowledgeItem(service, id, 'doc', orgTenantId, userId,
      'individual', userId, undefined, command);
    expect(await version(orgTenantId, 'individual', userId)).toBe(toBefore + 1n);
  });

  it('moves an artifact and linked upload across tenants with copied objects and vectors', async () => {
    const id = randomUUID();
    const uploadId = randomUUID();
    const operationId = randomUUID();
    const artifactKey = `${orgTenantId}/artifacts/${id}/revisions/original`;
    const uploadKey = `${orgTenantId}/uploads/${uploadId}/source.md`;
    await putObject(artifactKey, 'Artifact text', 'text/markdown');
    await putObject(uploadKey, 'Upload source', 'text/markdown');
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Portable document', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: artifactKey, scopeType: 'org', scopeId: orgTenantId,
      visibility: 'org', storedBy: userId } });
    await db.documentUpload.create({ data: { id: uploadId, tenantId: orgTenantId,
      userId, originalName: 'source.md', mimeType: 'text/markdown',
      sizeBytes: 13n, storageKey: uploadKey, status: 'done', artifactId: id } });
    await db.vectorRecord.create({ data: { vectorId: randomUUID(),
      tenantId: orgTenantId, sourceTable: 'artifacts', sourceId: `${id}:chunk:0`,
      chunkText: 'Artifact text', metadataJson: { scopeType: 'org', scopeId: orgTenantId } } });
    const fromBefore = await version(orgTenantId, 'org', orgTenantId);
    const toBefore = await version(personalTenantId, 'individual', userId);
    await moveKnowledgeItem(service, id, 'doc', orgTenantId, userId,
      'individual', userId, personalTenantId, { operationId });
    expect(await db.artifact.count({ where: { tenantId: orgTenantId, id } })).toBe(0);
    const artifact = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: personalTenantId, id,
    } } });
    expect(artifact).toMatchObject({ scopeType: 'individual', scopeId: userId,
      visibility: 'private', storedBy: userId });
    expect(artifact.storageKey.startsWith(`${personalTenantId}/artifacts/${id}/`)).toBe(true);
    expect((await getObjectBuffer(artifact.storageKey)).body.toString()).toBe('Artifact text');
    const upload = await db.documentUpload.findUniqueOrThrow({ where: { id: uploadId } });
    expect(upload.tenantId).toBe(personalTenantId);
    expect(upload.artifactId).toBe(id);
    expect(upload.storageKey.startsWith(`${personalTenantId}/uploads/${uploadId}/`)).toBe(true);
    expect((await getObjectBuffer(upload.storageKey)).body.toString()).toBe('Upload source');
    expect(await db.vectorRecord.findFirstOrThrow({ where: { tenantId: personalTenantId,
      sourceTable: 'artifacts', sourceId: `${id}:chunk:0`,
    } })).toMatchObject({ metadataJson: { scopeType: 'individual', scopeId: userId } });
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(fromBefore + 1n);
    expect(await version(personalTenantId, 'individual', userId)).toBe(toBefore + 1n);
    expect(await db.eventLog.count({ where: { operationKey: `web:artifact:transfer:${operationId}`,
      resourceId: id, tenantId: { in: [orgTenantId, personalTenantId] } } })).toBe(2);
  });

  it('rejects an artifact transfer prepared before the source changes', async () => {
    const id = randomUUID();
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Original', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${orgTenantId}/artifacts/${id}/revisions/one`,
      scopeType: 'org', scopeId: orgTenantId, visibility: 'org' } });
    const operationKey = `web:artifact:transfer:${randomUUID()}`;
    const prepared = await prepareArtifactTransfer({ fromTenantId: orgTenantId,
      toTenantId: orgTenantId, artifactId: id,
      toScope: { scopeType: 'individual', scopeId: userId },
      operationKey, principal: { kind: 'user', userId } });
    await db.artifact.update({ where: { tenantId_id: { tenantId: orgTenantId, id } },
      data: { name: 'Changed' } });
    await expect(commitArtifactTransfer(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: orgTenantId, id,
    } } })).toMatchObject({ name: 'Changed', scopeType: 'org', scopeId: orgTenantId });
    expect(await db.eventLog.count({ where: { tenantId: orgTenantId, operationKey } })).toBe(0);
  });

  it('rejects an artifact transfer when source membership is removed after preparation', async () => {
    const id = randomUUID();
    await db.artifact.create({ data: { id, tenantId: orgTenantId,
      name: 'Membership race', artifactType: 'doc', mimeType: 'text/markdown',
      storageKey: `${orgTenantId}/artifacts/${id}/revisions/one`,
      scopeType: 'org', scopeId: orgTenantId, visibility: 'org' } });
    const prepared = await prepareArtifactTransfer({ fromTenantId: orgTenantId,
      toTenantId: personalTenantId, artifactId: id,
      toScope: { scopeType: 'individual', scopeId: userId },
      operationKey: `web:artifact:transfer:${randomUUID()}`,
      principal: { kind: 'user', userId } });
    await db.userTenantMembership.delete({ where: { userId_tenantId: {
      userId, tenantId: orgTenantId,
    } } });
    try {
      await expect(commitArtifactTransfer(prepared)).rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE' });
      expect(await db.artifact.count({ where: { tenantId: orgTenantId, id } })).toBe(1);
      expect(await db.artifact.count({ where: { tenantId: personalTenantId, id } })).toBe(0);
    } finally {
      await db.userTenantMembership.create({ data: {
        userId, tenantId: orgTenantId, role: 'owner',
      } });
    }
  });

  it('moves a convention between scopes with two audits, two bumps and a stable retry', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await db.convention.create({ data: { id, tenantId: orgTenantId,
      scopeType: 'org', scopeId: orgTenantId, key: `transfer.${id}`,
      value: 'Imported', source: 'source://notion/page#connection=c1' } });
    const fromBefore = await version(orgTenantId, 'org', orgTenantId);
    const toBefore = await version(orgTenantId, 'individual', userId);
    await moveKnowledgeItem(service, id, 'convention', orgTenantId, userId,
      'individual', userId, undefined, { operationId });
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(fromBefore + 1n);
    expect(await version(orgTenantId, 'individual', userId)).toBe(toBefore + 1n);
    expect(await db.eventLog.count({ where: { tenantId: orgTenantId,
      operationKey: `web:convention:transfer:${operationId}`, resourceId: id } })).toBe(2);
    expect(await db.convention.findUniqueOrThrow({ where: { id } })).toMatchObject({
      scopeType: 'individual', scopeId: userId, source: `web-ui:detached:${id}`,
    });
    await moveKnowledgeItem(service, id, 'convention', orgTenantId, userId,
      'individual', userId, undefined, { operationId, expectedRevision: 1 });
    expect(await version(orgTenantId, 'individual', userId)).toBe(toBefore + 1n);
  });

  it('moves a fact across personal and org tenants with its vector and history', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await db.fact.create({ data: { id, tenantId: personalTenantId,
      scopeType: 'individual', scopeId: userId, key: `transfer.${id}`,
      valueJson: { value: 'Durable' }, storedBy: userId } });
    await db.vectorRecord.create({ data: { vectorId: randomUUID(),
      tenantId: personalTenantId, sourceTable: 'facts', sourceId: id,
      chunkText: 'Durable', metadataJson: { scopeType: 'individual', scopeId: userId } } });
    const fromBefore = await version(personalTenantId, 'individual', userId);
    const toBefore = await version(orgTenantId, 'org', orgTenantId);
    const command = { expectedRevision: 1, operationId };
    await moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'org', orgTenantId, personalTenantId, command);
    expect(await db.fact.count({ where: { tenantId: personalTenantId, id } })).toBe(0);
    expect(await db.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: orgTenantId, id } } })).toMatchObject({
      scopeType: 'org', scopeId: orgTenantId, revision: 3,
    });
    expect(await db.vectorRecord.findFirstOrThrow({ where: {
      tenantId: orgTenantId, sourceTable: 'facts', sourceId: id,
    } })).toMatchObject({ metadataJson: { scopeType: 'org', scopeId: orgTenantId } });
    expect(await version(personalTenantId, 'individual', userId)).toBe(fromBefore + 1n);
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(toBefore + 1n);
    expect(await db.factRevision.findFirstOrThrow({ where: { tenantId: personalTenantId, factId: id },
      orderBy: { captureSeq: 'desc' } })).toMatchObject({ captureKind: 'delete' });
    expect(await db.eventLog.count({ where: { operationKey: `web:fact:transfer:${operationId}`,
      resourceId: id, tenantId: { in: [personalTenantId, orgTenantId] } } })).toBe(2);
    await moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'org', orgTenantId, personalTenantId, command);
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(toBefore + 1n);
    await expect(moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'individual', userId, personalTenantId, command)).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    await expect(moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'org', orgTenantId, personalTenantId,
      { ...command, sourceTenantId: orgTenantId })).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  });

  it('moves a convention from org to personal with a source tombstone', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await db.convention.create({ data: { id, tenantId: orgTenantId,
      scopeType: 'org', scopeId: orgTenantId, key: `transfer.${id}`,
      value: 'Human rule', source: 'web-ui' } });
    const fromBefore = await version(orgTenantId, 'org', orgTenantId);
    const toBefore = await version(personalTenantId, 'individual', userId);
    await moveKnowledgeItem(service, id, 'convention', orgTenantId, userId,
      'individual', userId, personalTenantId, { operationId });
    expect(await db.convention.findUniqueOrThrow({ where: { id } })).toMatchObject({
      tenantId: personalTenantId, scopeType: 'individual', scopeId: userId,
    });
    expect(await db.conventionRevision.findFirstOrThrow({ where: {
      tenantId: orgTenantId, conventionId: id }, orderBy: { captureSeq: 'desc' } }))
      .toMatchObject({ captureKind: 'delete' });
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(fromBefore + 1n);
    expect(await version(personalTenantId, 'individual', userId)).toBe(toBefore + 1n);
    await moveKnowledgeItem(service, id, 'convention', orgTenantId, userId,
      'individual', userId, personalTenantId, { operationId });
    expect(await version(personalTenantId, 'individual', userId)).toBe(toBefore + 1n);
  });

  it('does not replace an existing destination fact with the same id', async () => {
    const id = randomUUID();
    await db.fact.create({ data: { id, tenantId: personalTenantId,
      scopeType: 'individual', scopeId: userId, key: `private.${id}`,
      valueJson: { value: 'Private' } } });
    await db.fact.create({ data: { id, tenantId: orgTenantId,
      scopeType: 'org', scopeId: orgTenantId, key: `org.${id}`,
      valueJson: { value: 'Org' } } });
    await expect(moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'org', orgTenantId, personalTenantId,
      { sourceTenantId: personalTenantId, expectedRevision: 1,
        operationId: randomUUID() })).rejects.toMatchObject({
      status: 409, response: { code: 'VERSION_CONFLICT' },
    });
    expect(await db.fact.count({ where: { id, tenantId: personalTenantId } })).toBe(1);
    expect(await db.fact.count({ where: { id, tenantId: orgTenantId } })).toBe(1);
  });

  it('rejects a transfer when destination membership ends after preparation', async () => {
    const id = randomUUID();
    await db.fact.create({ data: { id, tenantId: personalTenantId,
      scopeType: 'individual', scopeId: userId, key: `transfer.${id}`,
      valueJson: { value: 'Keep private' } } });
    const prepared = await prepareTransfer({ kind: 'fact', fromTenantId: personalTenantId,
      toTenantId: orgTenantId, recordId: id,
      toScope: { scopeType: 'org', scopeId: orgTenantId }, expectedRevision: 1,
      operationKey: `web:fact:transfer:${randomUUID()}`,
      principal: { kind: 'user', userId } });
    await db.userTenantMembership.delete({ where: { userId_tenantId: {
      userId, tenantId: orgTenantId } } });
    try {
      await expect(commitTransfer(prepared)).rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE' });
      expect(await db.fact.count({ where: { tenantId: personalTenantId, id } })).toBe(1);
      expect(await db.fact.count({ where: { tenantId: orgTenantId, id } })).toBe(0);
    } finally {
      await db.userTenantMembership.create({ data: { userId, tenantId: orgTenantId,
        role: 'owner' } });
    }
  });

  it('rejects a stale browser fact transfer without changing either scope', async () => {
    const id = randomUUID();
    await db.fact.create({ data: { id, tenantId: orgTenantId,
      scopeType: 'org', scopeId: orgTenantId, key: `transfer.${id}`,
      valueJson: { value: 'Current' }, revision: 2 } });
    const before = await version(orgTenantId, 'org', orgTenantId);
    await expect(moveKnowledgeItem(service, id, 'fact', orgTenantId, userId,
      'individual', userId, undefined,
      { expectedRevision: 1, operationId: randomUUID() })).rejects.toMatchObject({
      status: 409, response: { code: 'VERSION_CONFLICT' },
    });
    expect(await version(orgTenantId, 'org', orgTenantId)).toBe(before);
    expect(await db.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId: orgTenantId, id } } })).toMatchObject({ scopeType: 'org', scopeId: orgTenantId });
  });

  it('rejects a transfer key already used in its destination tenant', async () => {
    const id = randomUUID();
    const operationKey = `web:fact:transfer:${randomUUID()}`;
    await db.fact.create({ data: { id, tenantId: personalTenantId,
      scopeType: 'individual', scopeId: userId, key: `transfer.${id}`,
      valueJson: { value: 'Stay private' } } });
    await db.continuityOperation.create({ data: { tenantId: orgTenantId,
      operationKey, principalType: 'user', principalId: userId,
      action: 'fact.create', targetType: 'fact', targetId: randomUUID(),
      payloadHash: 'different', resultJson: {} } });
    const prepared = await prepareTransfer({ kind: 'fact', fromTenantId: personalTenantId,
      toTenantId: orgTenantId, recordId: id,
      toScope: { scopeType: 'org', scopeId: orgTenantId }, expectedRevision: 1,
      operationKey, principal: { kind: 'user', userId } });
    await expect(commitTransfer(prepared)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await db.fact.count({ where: { tenantId: personalTenantId, id } })).toBe(1);
    expect(await db.fact.count({ where: { tenantId: orgTenantId, id } })).toBe(0);
  });

  it('duplicates conventions independently when two tenants use the same operation ID', async () => {
    const orgId = randomUUID();
    const personalId = randomUUID();
    const operationId = randomUUID();
    await db.convention.createMany({ data: [
      { id: orgId, tenantId: orgTenantId, scopeType: 'individual', scopeId: userId,
        key: `org.duplicate.${orgId}`, value: 'Org value', source: 'web-ui' },
      { id: personalId, tenantId: personalTenantId, scopeType: 'individual', scopeId: userId,
        key: `personal.duplicate.${personalId}`, value: 'Personal value', source: 'web-ui' },
    ] });
    const orgCopy = await duplicateKnowledgeItem(service, orgId, 'convention', orgTenantId,
      userId, personalTenantId, operationId);
    const personalCopy = await duplicateKnowledgeItem(service, personalId, 'convention', orgTenantId,
      userId, personalTenantId, operationId);
    expect(personalCopy.id).not.toBe(orgCopy.id);
    expect(await db.convention.count({ where: { id: { in: [orgCopy.id, personalCopy.id] } } })).toBe(2);
    expect(await version(orgTenantId, 'individual', userId)).toBeGreaterThan(0n);
    expect(await version(personalTenantId, 'individual', userId)).toBeGreaterThan(0n);
  });
});
