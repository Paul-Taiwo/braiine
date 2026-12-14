import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';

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

vi.mock('../index-enqueuer.js', () => ({ enqueueArtifactIndexJob: vi.fn(async () => {}) }));

import type { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { commitSkillImport, dispatchArtifactOutbox, prepareSkillImport,
  queueArtifactStorageCleanup, releaseArtifactStorageCleanup } from '@one-brain/continuity-writes';
import { deleteObject, getObject, putObject } from '@one-brain/storage';
import { enqueueArtifactIndexJob } from '../index-enqueuer.js';
import { SkillImportService } from './import.service.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const tenantId = `skill-import-${randomUUID()}`;
const userId = randomUUID();
const service = new SkillImportService({ client: db } as PrismaService);

function mockGitHub(files: Array<{ path: string; content: string }>) {
  const blobs = new Map(files.map((file, index) => [`blob-${index}`, file.content]));
  vi.stubGlobal('fetch', vi.fn(async (value: string | URL) => {
    const url = String(value);
    if (url.includes('/commits?')) {
      return new Response(JSON.stringify([{ sha: 'commit-one' }]), { status: 200 });
    }
    if (url.includes('/git/trees/')) {
      return new Response(JSON.stringify({ sha: 'tree-one', truncated: false,
        tree: files.map((file, index) => ({ path: file.path, type: 'blob',
          mode: '100644', sha: `blob-${index}`, size: file.content.length })) }),
      { status: 200 });
    }
    const sha = url.split('/').at(-1)!;
    const content = blobs.get(sha);
    if (content !== undefined) {
      return new Response(JSON.stringify({ content: Buffer.from(content).toString('base64'),
        encoding: 'base64', size: content.length }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  }));
}

async function stateVersion(): Promise<bigint> {
  const row = await db.workingState.findUnique({ where: {
    tenantId_scopeType_scopeId_stateKey: {
      tenantId, scopeType: 'individual', scopeId: userId, stateKey: 'last_event',
    },
  } });
  return row?.version ?? 0n;
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Skill import continuity' } });
  await db.user.create({ data: { id: userId, email: `${userId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId, tenantId, role: 'owner' } });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.artifact.deleteMany({ where: { tenantId } });
  await db.knowledgeFolder.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.delete({ where: { id: userId } });
  await db.tenant.delete({ where: { id: tenantId } });
  await db.$disconnect();
});

describe('skill import continuity', () => {
  it('commits a fetched skill tree with one version, audit and retry receipt', async () => {
    mockGitHub([
      { path: 'SKILL.md', content: '---\nname: Example\n---\nUse this skill.' },
      { path: 'references/guide.md', content: 'A reference guide.' },
    ]);
    const operationId = randomUUID();
    const input = { sourceUrl: 'https://github.com/example/skill/tree/main',
      operationId };
    const before = await stateVersion();
    const first = await service.importSkill(tenantId, userId, input);
    expect(first).toMatchObject({ fileCount: 2, sourceCommitSha: 'commit-one' });
    expect(await db.knowledgeFolder.count({ where: { tenantId } })).toBe(2);
    expect(await db.artifact.count({ where: { tenantId } })).toBe(2);
    expect(await stateVersion()).toBe(before + 1n);
    const operationKey = `web:skill-import:${operationId}`;
    expect(await db.eventLog.count({ where: { tenantId, operationKey,
      resourceType: { in: ['folder', 'artifact'] } } })).toBe(4);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey,
      action: 'skill.import' } })).toBe(1);
    const second = await service.importSkill(tenantId, userId, input);
    expect(second).toEqual(first);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.knowledgeFolder.count({ where: { tenantId } })).toBe(2);
    expect(await db.artifact.count({ where: { tenantId } })).toBe(2);
  });

  it('rejects changed content under an imported operation ID without changing the first tree', async () => {
    const operationId = randomUUID();
    const input = { sourceUrl: 'https://github.com/example/skill/tree/main', operationId };
    mockGitHub([{ path: 'SKILL.md', content: 'Original content' }]);
    const first = await service.importSkill(tenantId, userId, input);
    const before = await stateVersion();
    mockGitHub([{ path: 'SKILL.md', content: 'Changed content' }]);
    await expect(service.importSkill(tenantId, userId, input)).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(await stateVersion()).toBe(before);
    expect(await db.knowledgeFolder.count({ where: { tenantId, id: first.folderId } })).toBe(1);
    expect(await db.artifact.count({ where: { tenantId, folderId: first.folderId } })).toBe(1);
  });

  it('does not open a partial tree when a later GitHub blob fetch fails', async () => {
    mockGitHub([
      { path: 'SKILL.md', content: 'First file' },
      { path: 'references/guide.md', content: 'Second file' },
    ]);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (value: string | URL) => {
      if (String(value).endsWith('/blob-1')) {
        return new Response('Blob unavailable', { status: 503 });
      }
      return originalFetch(value);
    }));
    const before = await stateVersion();
    const folderCount = await db.knowledgeFolder.count({ where: { tenantId } });
    const artifactCount = await db.artifact.count({ where: { tenantId } });
    await expect(service.importSkill(tenantId, userId, {
      sourceUrl: 'https://github.com/example/skill/tree/main',
      operationId: randomUUID(),
    })).rejects.toThrow();
    expect(await stateVersion()).toBe(before);
    expect(await db.knowledgeFolder.count({ where: { tenantId } })).toBe(folderCount);
    expect(await db.artifact.count({ where: { tenantId } })).toBe(artifactCount);
  });

  it('keeps failed staged-object cleanup in the outbox without opening a tree', async () => {
    mockGitHub([
      { path: 'SKILL.md', content: 'First staged file' },
      { path: 'guide.md', content: 'Second staged file' },
    ]);
    const operationId = randomUUID();
    const firstArtifactId = `art_${createHash('sha256').update(JSON.stringify([
      tenantId, userId, operationId, 'SKILL.md',
    ])).digest('hex').slice(0, 32)}`;
    const originalPut = vi.mocked(putObject).getMockImplementation()!;
    vi.mocked(putObject).mockImplementationOnce(originalPut);
    vi.mocked(putObject).mockRejectedValueOnce(new Error('Storage unavailable'));
    const originalDelete = vi.mocked(deleteObject).getMockImplementation()!;
    let cleanupFailed = false;
    vi.mocked(deleteObject).mockImplementation(async (key: string) => {
      if (!cleanupFailed && key.startsWith(`${tenantId}/artifacts/${firstArtifactId}/`)) {
        cleanupFailed = true;
        throw new Error('Cleanup unavailable');
      }
      return originalDelete(key);
    });
    const before = await stateVersion();
    await expect(service.importSkill(tenantId, userId, {
      sourceUrl: 'https://github.com/example/skill/tree/main', operationId,
    })).rejects.toMatchObject({ status: 503 });
    expect(await stateVersion()).toBe(before);
    expect(await db.artifact.count({ where: { tenantId, id: firstArtifactId } })).toBe(0);
    const cleanup = await db.continuityOutbox.findFirstOrThrow({ where: { tenantId,
      queueName: 'storage-cleanup', jobKey: { startsWith:
        `${tenantId}/artifacts/${firstArtifactId}/` } } });
    expect(cleanup).toMatchObject({ status: 'pending', attempts: 1 });
    expect((await getObject(cleanup.jobKey)).body).toBe('First staged file');
    await releaseArtifactStorageCleanup(tenantId, cleanup.jobKey);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex: enqueueArtifactIndexJob,
      deleteObject });
    await expect(getObject(cleanup.jobKey)).rejects.toThrow('Object not found');
    vi.mocked(deleteObject).mockImplementation(originalDelete);
  });

  it('places an org import in the tenant scope when scopeId is omitted', async () => {
    mockGitHub([{ path: 'SKILL.md', content: 'Org skill' }]);
    const result = await service.importSkill(tenantId, userId, {
      sourceUrl: 'https://github.com/example/skill/tree/main',
      scopeType: 'org', operationId: randomUUID(),
    });
    expect(await db.knowledgeFolder.findUniqueOrThrow({ where: { id: result.folderId } }))
      .toMatchObject({ scopeType: 'org', scopeId: tenantId });
    expect(await db.artifact.findFirstOrThrow({ where: { tenantId,
      folderId: result.folderId } })).toMatchObject({
      scopeType: 'org', scopeId: tenantId, visibility: 'org',
    });
  });

  it('rejects an import prepared before its user loses membership', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      const folderId = randomUUID();
      const artifactId = randomUUID();
      const prepared = prepareSkillImport({ tenantId, rootFolderId: folderId,
        operationKey: `web:skill-import:${randomUUID()}`,
        sourceUrl: 'https://github.com/example/skill', sourceCommitSha: 'commit-one',
        scope: { scopeType: 'individual', scopeId: formerUserId },
        folders: [{ id: folderId, name: 'Revoked import', parentId: null,
          description: null }],
        artifacts: [{ id: artifactId, name: 'SKILL.md', folderId,
          description: null, mimeType: 'text/markdown',
          storageKey: `${tenantId}/artifacts/${artifactId}/source.md`,
          contentHash: 'a'.repeat(64), sizeBytes: 1,
          parsedMeta: {}, shouldIndex: true }],
        principal: { kind: 'user', userId: formerUserId } });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      await expect(commitSkillImport(prepared))
        .rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE' });
      expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(0);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { tenantId,
        userId: formerUserId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('rolls back the entire import if a later staged object has no cleanup intent', async () => {
    const folderId = randomUUID();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const firstKey = `${tenantId}/artifacts/${firstId}/source.md`;
    const operationKey = `web:skill-import:${randomUUID()}`;
    await queueArtifactStorageCleanup(tenantId, firstKey);
    const before = await stateVersion();
    const artifact = (id: string, storageKey: string) => ({ id, name: `${id}.md`,
      folderId, description: null, mimeType: 'text/markdown', storageKey,
      contentHash: 'b'.repeat(64), sizeBytes: 1, parsedMeta: {}, shouldIndex: true });
    const prepared = prepareSkillImport({ tenantId, rootFolderId: folderId,
      operationKey, sourceUrl: 'https://github.com/example/skill',
      sourceCommitSha: 'commit-one',
      scope: { scopeType: 'individual', scopeId: userId },
      folders: [{ id: folderId, name: 'Atomic import', parentId: null,
        description: null }],
      artifacts: [artifact(firstId, firstKey),
        artifact(secondId, `${tenantId}/artifacts/${secondId}/source.md`)],
      principal: { kind: 'user', userId } });
    await expect(commitSkillImport(prepared))
      .rejects.toMatchObject({ code: 'INVALID_OPERATION' });
    expect(await db.knowledgeFolder.count({ where: { tenantId, id: folderId } })).toBe(0);
    expect(await db.artifact.count({ where: { tenantId,
      id: { in: [firstId, secondId] } } })).toBe(0);
    expect(await db.eventLog.count({ where: { tenantId, operationKey } })).toBe(0);
    expect(await db.continuityOperation.count({ where: { tenantId, operationKey } })).toBe(0);
    expect(await stateVersion()).toBe(before);
  });
});
