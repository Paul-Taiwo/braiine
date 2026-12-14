import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@one-brain/storage', () => {
  const store = new Map<string, { body: string; contentType: string }>();
  return {
    putObject: vi.fn(async (key: string, body: Buffer | string, contentType: string) => {
      store.set(key, { body: body.toString(), contentType });
    }),
    getObject: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return item;
    }),
    getObjectBuffer: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return { body: Buffer.from(item.body), contentType: item.contentType };
    }),
    deleteObject: vi.fn(async (key: string) => { store.delete(key); }),
  };
});

vi.mock('./index-enqueuer.js', () => ({
  enqueueArtifactIndexJob: vi.fn(async () => {}),
  closeIndexEnqueuer: vi.fn(async () => {}),
}));

import { PrismaClient } from '@prisma/client';
import { FakeAdapter } from '@one-brain/connectors';
import { dispatchArtifactOutbox } from '@one-brain/continuity-writes';
import { deleteObject, getObject, putObject } from '@one-brain/storage';
import { readArtifact } from '../../../../ingest-service/src/artifact.js';
import { processArtifactIndexJob } from '../../../../ingest-service/src/artifact-index-queue.js';
import { runSyncRoot } from '../../../../ingest-service/src/connector-sync.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { closeIndexEnqueuer } from './index-enqueuer.js';
import { archiveKnowledgeItem, deleteKnowledgeItem, updateKnowledgeItem } from './knowledge-mutations.js';

beforeAll(() => {
  const rootDir = fileURLToPath(new URL('../../../../../', import.meta.url));
  execSync('bash scripts/migrate_up.sh', { cwd: rootDir, stdio: 'inherit', env: { ...process.env } });
}, 30_000);

describe('connector artifact human takeover', () => {
  it('keeps permanently deleted connector facts and decisions deleted on the next revision', async () => {
    const suffix = randomUUID().replaceAll('-', '');
    const tenantId = `claim-delete-${suffix}`;
    const actorId = `actor-${suffix}`;
    const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
    const service = { client: db } as PrismaService;
    await db.tenant.create({ data: { id: tenantId, name: tenantId } });
    await db.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
    const connection = await db.connection.create({ data: {
      id: `conn_${suffix}`, tenantId, kind: 'fake', credentialsEncrypted: 'x', createdBy: actorId,
    } });
    const root = await db.syncRoot.create({ data: {
      id: `root_${suffix}`, tenantId, connectionId: connection.id,
      externalId: 'root-1', title: 'Source docs', rootType: 'page', extractFacts: true,
    } });
    const adapter = new FakeAdapter();
    const extract = async () => ({ facts: [{ key: 'deleted.fact', value: 'one', confidence: 0.6 }],
      decisions: [{ title: 'Deleted decision', rationale: 'One' }], tasks: [], conventions: [], entities: [], edges: [] });
    const sync = async (revision: string, folderId: string | null) => {
      adapter.setFixture('root-1', [{ externalId: 'doc-1', title: 'Doc', revision,
        parentExternalId: null, markdown: `# ${revision}` }]);
      return runSyncRoot({ adapter, credentials: { accessToken: 't' },
        connection: { id: connection.id, tenantId, kind: 'fake' },
        root: { id: root.id, externalId: 'root-1', title: 'Source docs', extractFacts: true, folderId },
        runKind: 'manual', extract });
    };
    try {
      await sync('r1', null);
      const fact = await db.fact.findFirstOrThrow({ where: { tenantId, key: 'deleted.fact' } });
      const decision = await db.decision.findFirstOrThrow({ where: { tenantId, title: 'Deleted decision' } });
      await deleteKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId,
        { expectedRevision: fact.revision, operationId: randomUUID() });
      await deleteKnowledgeItem(service, decision.id, 'decision', tenantId, undefined, actorId,
        { expectedRevision: decision.revision, operationId: randomUUID() });
      const fresh = await db.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
      await sync('r2', fresh.folderId);
      expect(await db.fact.count({ where: { tenantId, key: 'deleted.fact' } })).toBe(0);
      expect(await db.decision.count({ where: { tenantId, title: 'Deleted decision' } })).toBe(0);
    } finally {
      await closeIndexEnqueuer();
      await db.vectorRecord.deleteMany({ where: { tenantId } });
      await db.eventLog.deleteMany({ where: { tenantId } });
      await db.workingState.deleteMany({ where: { tenantId } });
      await db.fact.deleteMany({ where: { tenantId } });
      await db.decision.deleteMany({ where: { tenantId } });
      await db.syncedDocument.deleteMany({ where: { tenantId } });
      await db.artifact.deleteMany({ where: { tenantId } });
      await db.knowledgeFolder.deleteMany({ where: { tenantId } });
      await db.syncRun.deleteMany({ where: { tenantId } });
      await db.syncRoot.deleteMany({ where: { tenantId } });
      await db.connection.deleteMany({ where: { tenantId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId } });
      await db.user.deleteMany({ where: { id: actorId } });
      await db.tenant.deleteMany({ where: { id: tenantId } });
      await db.$disconnect();
    }
  }, 30_000);
  it('keeps the human document through removal and gives returning source its own artifact', async () => {
    const suffix = randomUUID().replaceAll('-', '');
    const tenantId = `artifact-takeover-${suffix}`;
    const actorId = `actor-${suffix}`;
    const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
    const service = { client: db } as PrismaService;
    const scope = { scopeType: 'org' as const, scopeId: tenantId };
    await db.tenant.create({ data: { id: tenantId, name: tenantId } });
    await db.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
    await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
    const connection = await db.connection.create({ data: {
      id: `conn_${suffix}`, tenantId, kind: 'fake', credentialsEncrypted: 'x', createdBy: actorId,
    } });
    const root = await db.syncRoot.create({ data: {
      id: `root_${suffix}`, tenantId, connectionId: connection.id,
      externalId: 'root-1', title: 'Source docs', rootType: 'page', extractFacts: false,
    } });
    const adapter = new FakeAdapter();
    const fixture = (revision: string, markdown: string) => adapter.setFixture('root-1', [{
      externalId: 'doc-1', title: 'Source doc', revision, parentExternalId: null, markdown,
    }]);
    const sync = async (folderId: string | null) => runSyncRoot({
      adapter, credentials: { accessToken: 't' },
      connection: { id: connection.id, tenantId, kind: 'fake' },
      root: { id: root.id, externalId: 'root-1', title: 'Source docs', extractFacts: false, folderId },
      runKind: 'manual',
    });
    const content = async (artifactId: string) =>
      (await readArtifact(tenantId, actorId, scope, artifactId)).content;
    try {
      fixture('r1', '# Original source');
      expect((await sync(null)).created).toBe(1);
      const folderId = (await db.syncRoot.findUniqueOrThrow({ where: { id: root.id } })).folderId;
      const initial = await db.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      const firstKey = (await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: initial.artifactId } },
      })).storageKey;
      fixture('r1b', '# Source refresh before review');
      expect((await sync(folderId)).updated).toBe(1);
      expect(await db.continuityOutbox.findUniqueOrThrow({ where: {
        tenantId_queueName_jobKey: { tenantId, queueName: 'storage-cleanup', jobKey: firstKey },
      } })).toMatchObject({ status: 'pending' });
      vi.mocked(deleteObject).mockRejectedValueOnce(new Error('old object cleanup unavailable'));
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(firstKey)).resolves.toBeDefined();

      await updateKnowledgeItem(service, initial.artifactId, 'doc', tenantId,
        { content: '# Human-reviewed source', operationId: randomUUID() },
        undefined, undefined, actorId);
      expect((await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: initial.artifactId } },
      })).storedBy).toBe(actorId);
      adapter.setFixture('root-1', []);
      expect((await sync(folderId)).deleted).toBe(1);
      await db.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
        tenantId, queueName: 'storage-cleanup', jobKey: firstKey } },
      data: { availableAt: new Date(0) } });
      await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
      await expect(getObject(firstKey)).rejects.toThrow('no object');
      expect(await content(initial.artifactId)).toBe('# Human-reviewed source');
      const humanArtifact = await db.artifact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: initial.artifactId,
      } } });
      await processArtifactIndexJob({ data: { tenantId, artifactId: initial.artifactId,
        storageKey: humanArtifact.storageKey } });
      const humanChunks = await db.vectorRecord.findMany({ where: {
        tenantId, sourceTable: 'artifacts', sourceId: { startsWith: `${initial.artifactId}:chunk:` },
      } });
      expect(humanChunks.map((chunk) => chunk.chunkText)).toContain('# Human-reviewed source');

      fixture('r2', '# New source revision');
      expect((await sync(folderId)).created).toBe(1);
      const returned = await db.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      expect(returned.artifactId).not.toBe(initial.artifactId);
      expect(await content(initial.artifactId)).toBe('# Human-reviewed source');
      expect(await content(returned.artifactId)).toBe('# New source revision');

      await updateKnowledgeItem(service, returned.artifactId, 'doc', tenantId,
        { content: '# Second human review', operationId: randomUUID() },
        undefined, undefined, actorId);
      fixture('r3', '# Later upstream revision');
      expect((await sync(folderId)).updated).toBe(1);
      const later = await db.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      expect(later.artifactId).not.toBe(returned.artifactId);
      expect(await content(returned.artifactId)).toBe('# Second human review');
      expect(await content(later.artifactId)).toBe('# Later upstream revision');

      const laterKey = (await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: later.artifactId } },
      })).storageKey;
      await archiveKnowledgeItem(service, later.artifactId, 'doc', tenantId, undefined, actorId,
        { operationId: randomUUID() });
      expect((await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: later.artifactId } },
      })).storedBy).toBe(actorId);
      adapter.setFixture('root-1', []);
      expect((await sync(folderId)).deleted).toBe(1);
      expect((await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: later.artifactId } },
      })).visibility).toBe('archived');
      await expect(getObject(laterKey)).resolves.toBeDefined();
      fixture('r4', '# Source after human archive');
      expect((await sync(folderId)).created).toBe(1);
      const afterArchive = await db.syncedDocument.findFirstOrThrow({ where: { syncRootId: root.id } });
      expect(afterArchive.artifactId).not.toBe(later.artifactId);
      expect(await content(afterArchive.artifactId)).toBe('# Source after human archive');

      const originalUpload = vi.mocked(putObject).getMockImplementation();
      if (!originalUpload) throw new Error('storage upload stub missing');
      const preEditKey = (await db.artifact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: afterArchive.artifactId } },
      })).storageKey;
      let losingKey = '';
      let startFirst!: () => void;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => { startFirst = resolve; });
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      vi.mocked(putObject).mockImplementationOnce(async (...args) => {
        losingKey = args[0];
        startFirst();
        await firstGate;
        await originalUpload(...args);
      });
      const losingEdit = updateKnowledgeItem(service, afterArchive.artifactId, 'doc', tenantId,
        { content: '# Losing human edit', operationId: randomUUID() },
        undefined, undefined, actorId);
      await firstStarted;
      await updateKnowledgeItem(service, afterArchive.artifactId, 'doc', tenantId,
        { content: '# Winning human edit', operationId: randomUUID() },
        undefined, undefined, actorId);
      releaseFirst();
      await expect(losingEdit).rejects.toMatchObject({ status: 409,
        response: { code: 'STALE_PREPARE' } });
      expect(await content(afterArchive.artifactId)).toBe('# Winning human edit');
      await expect(getObject(losingKey)).rejects.toThrow('no object');
      await expect(getObject(preEditKey)).rejects.toThrow('no object');
    } finally {
      await closeIndexEnqueuer();
      await db.vectorRecord.deleteMany({ where: { tenantId } });
      await db.eventLog.deleteMany({ where: { tenantId } });
      await db.workingState.deleteMany({ where: { tenantId } });
      await db.syncedDocument.deleteMany({ where: { tenantId } });
      await db.artifact.deleteMany({ where: { tenantId } });
      await db.knowledgeFolder.deleteMany({ where: { tenantId } });
      await db.syncRun.deleteMany({ where: { tenantId } });
      await db.syncRoot.deleteMany({ where: { tenantId } });
      await db.connection.deleteMany({ where: { tenantId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId } });
      await db.user.deleteMany({ where: { id: actorId } });
      await db.tenant.deleteMany({ where: { id: tenantId } });
      await db.$disconnect();
    }
  }, 30_000);
});
