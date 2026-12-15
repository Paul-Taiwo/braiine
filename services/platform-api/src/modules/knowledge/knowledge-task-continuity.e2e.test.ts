import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { upsertDecision, upsertTask, taskOperationOptions } from '@one-brain/continuity-writes/test-fixtures';
import { drainVectorOutbox, writeDecisionForPrincipal, writeTaskForPrincipal } from '@one-brain/continuity-writes';
import { dispatchToolCall } from '../../../../mcp-server/src/index.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { archiveKnowledgeItem as archiveKnowledgeItemRaw,
  restoreKnowledgeItem as restoreKnowledgeItemRaw,
  updateKnowledgeTaskStatus } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const tenantId = randomUUID();
const actorId = randomUUID();
const service = { client: db } as PrismaService;

async function lifecycleCommand(kind: string, id: string): Promise<{ expectedRevision: number; operationId: string }> {
  const row = kind === 'decision'
    ? await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })
    : await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
  return { expectedRevision: row.revision, operationId: randomUUID() };
}

async function archiveKnowledgeItem(handle: PrismaService, id: string, kind: string,
  targetTenantId: string, personalTenantId?: string, requesterId?: string,
  command?: { expectedRevision?: number; operationId: string }) {
  return archiveKnowledgeItemRaw(handle, id, kind, targetTenantId, personalTenantId,
    requesterId, command ?? await lifecycleCommand(kind, id));
}

async function restoreKnowledgeItem(handle: PrismaService, id: string, kind: string,
  targetTenantId: string, personalTenantId?: string, requesterId?: string,
  command?: { expectedRevision?: number; operationId: string }) {
  return restoreKnowledgeItemRaw(handle, id, kind, targetTenantId, personalTenantId,
    requesterId, command ?? await lifecycleCommand(kind, id));
}

async function individualStateVersion(): Promise<bigint> {
  const row = await db.workingState.findUnique({
    where: { tenantId_scopeType_scopeId_stateKey: {
      tenantId, scopeType: 'individual', scopeId: actorId, stateKey: 'last_event',
    } },
    select: { version: true },
  });
  return row?.version ?? 0n;
}

function pausedTaskRead(): { service: PrismaService; read: Promise<void>; release: () => void } {
  let signalRead!: () => void;
  let release!: () => void;
  const read = new Promise<void>((resolve) => { signalRead = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const client = {
    $transaction: (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(callback),
    userTenantMembership: db.userTenantMembership,
    continuityOperation: db.continuityOperation,
    task: {
      findFirst: async (args: Prisma.TaskFindFirstArgs) => {
        const row = await db.task.findFirst(args);
        signalRead();
        await hold;
        return row;
      },
      updateMany: (args: Prisma.TaskUpdateManyArgs) => db.task.updateMany(args),
    },
  };
  return { service: { client } as unknown as PrismaService, read, release };
}

function pausedDecisionRead(): { service: PrismaService; read: Promise<void>; release: () => void } {
  let signalRead!: () => void;
  let release!: () => void;
  const read = new Promise<void>((resolve) => { signalRead = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const client = {
    $transaction: (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(callback),
    userTenantMembership: db.userTenantMembership,
    continuityOperation: db.continuityOperation,
    decision: {
      findFirst: async (args: Prisma.DecisionFindFirstArgs) => {
        const row = await db.decision.findFirst(args);
        signalRead();
        await hold;
        return row;
      },
      updateMany: (args: Prisma.DecisionUpdateManyArgs) => db.decision.updateMany(args),
    },
  };
  return { service: { client } as unknown as PrismaService, read, release };
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Task continuity race test' } });
  await db.user.create({ data: { id: actorId, email: `${actorId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
});

afterAll(async () => {
  await db.projectionJob.deleteMany({ where: { tenantId } });
  await db.eventLink.deleteMany({ where: { tenantId } });
  await db.packetTrace.deleteMany({ where: { tenantId } });
  await db.eventLog.deleteMany({ where: { tenantId } });
  await db.taskOperation.deleteMany({ where: { tenantId } });
  await db.$executeRaw`DELETE FROM vector_records WHERE tenant_id = ${tenantId}`;
  await db.workingState.deleteMany({ where: { tenantId } });
  await db.decision.deleteMany({ where: { tenantId } });
  await db.task.deleteMany({ where: { tenantId } });
  await db.commitment.deleteMany({ where: { tenantId } });
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.delete({ where: { id: actorId } });
  await db.$disconnect();
});

describe('web record lifecycle receipts', () => {
  it('requires the revision and operation ID for a decision or task archive', async () => {
    const decisionId = randomUUID();
    const taskId = randomUUID();
    await db.decision.create({ data: { id: decisionId, tenantId, title: 'Protected decision',
      scopeType: 'individual', scopeId: actorId } });
    await db.task.create({ data: { id: taskId, tenantId, title: 'Protected task',
      scopeType: 'individual', scopeId: actorId } });
    await expect(archiveKnowledgeItemRaw(service, decisionId, 'decision', tenantId,
      undefined, actorId)).rejects.toMatchObject({ status: 400 });
    await expect(archiveKnowledgeItemRaw(service, taskId, 'task', tenantId,
      undefined, actorId)).rejects.toMatchObject({ status: 400 });
  });

  for (const kind of ['decision', 'task'] as const) {
    it(`removes and restores the ${kind} vector without replaying an old restore`, async () => {
      const id = randomUUID();
      const scope = { scopeType: 'individual' as const, scopeId: actorId };
      const principal = { kind: 'user' as const, userId: actorId };
      if (kind === 'decision') {
        await writeDecisionForPrincipal({ id, tenantId, title: 'Review retention',
          status: 'accepted', operationId: randomUUID(), scope }, principal);
      } else {
        await writeTaskForPrincipal({ id, tenantId, title: 'Review retention',
          status: 'blocked', operationId: randomUUID(), scope }, principal);
      }
      await drainVectorOutbox({ tenantId });
      expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } }))
        .toBe(1);
      const archive = { expectedRevision: 1, operationId: randomUUID() };
      const before = await individualStateVersion();
      await archiveKnowledgeItem(service, id, kind, tenantId, undefined, actorId, archive);
      expect(await individualStateVersion()).toBe(before + 1n);
      expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } }))
        .toBe(0);
      await archiveKnowledgeItem(service, id, kind, tenantId, undefined, actorId, archive);
      expect(await individualStateVersion()).toBe(before + 1n);
      const restore = { expectedRevision: 2, operationId: randomUUID() };
      await restoreKnowledgeItem(service, id, kind, tenantId, undefined, actorId, restore);
      await drainVectorOutbox({ tenantId });
      expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } }))
        .toBe(1);
      await archiveKnowledgeItem(service, id, kind, tenantId, undefined, actorId,
        { expectedRevision: 3, operationId: randomUUID() });
      const beforeReplay = await individualStateVersion();
      await restoreKnowledgeItem(service, id, kind, tenantId, undefined, actorId, restore);
      expect(await individualStateVersion()).toBe(beforeReplay);
      expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } }))
        .toBe(0);
      const row = kind === 'decision'
        ? await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })
        : await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
      expect(row.status).toBe('archived');
    });
  }

  it('rejects a former member archiving a private task', async () => {
    const formerUserId = randomUUID();
    const id = randomUUID();
    await db.user.create({ data: { id: formerUserId, email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId, tenantId, role: 'member' } });
    try {
      await writeTaskForPrincipal({ id, tenantId, title: 'Private work',
        status: 'open', operationId: randomUUID(),
        scope: { scopeType: 'individual', scopeId: formerUserId } },
      { kind: 'user', userId: formerUserId });
      await db.userTenantMembership.delete({ where: { userId_tenantId: { userId: formerUserId, tenantId } } });
      await expect(archiveKnowledgeItem(service, id, 'task', tenantId, undefined, formerUserId,
        { expectedRevision: 1, operationId: randomUUID() })).rejects.toMatchObject({ status: 403 });
      expect((await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).status)
        .toBe('open');
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });
});

describe('Knowledge decision archive and MCP writes', () => {
  it('advances the resume version only when a decision archive or restore changes state', async () => {
    const id = randomUUID();
    await db.decision.create({ data: {
      id, tenantId, title: 'Keep deployment paused', status: 'accepted',
      scopeType: 'individual', scopeId: actorId,
    } });
    const before = await individualStateVersion();
    await archiveKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 1n);
    await archiveKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 1n);
    await restoreKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 2n);
    await restoreKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 2n);
  });

  it('preserves the original status and rationale through repeated archive and restore', async () => {
    const id = randomUUID();
    await db.decision.create({ data: { id, tenantId, title: 'Hold replay', status: 'accepted', rationale: 'Check delivery IDs', scopeType: 'org', scopeId: tenantId } });
    await archiveKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    await archiveKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'archived', archivedFromStatus: 'accepted', rationale: 'Check delivery IDs', revision: 2 });

    await restoreKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    await restoreKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    expect(await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'accepted', archivedFromStatus: null, rationale: 'Check delivery IDs', revision: 3 });
    expect((await db.decisionRevision.findMany({ where: { tenantId, decisionId: id }, orderBy: { revision: 'asc' } }))
      .map((row) => [row.revision, row.status])).toEqual([[1, 'accepted'], [2, 'archived'], [3, 'accepted']]);
  });

  it('does not archive over a concurrent agent decision update', async () => {
    const id = randomUUID();
    await db.decision.create({ data: { id, tenantId, title: 'Hold replay', status: 'accepted', rationale: 'Initial reason', scopeType: 'org', scopeId: tenantId } });
    const pause = pausedDecisionRead();
    const archiving = archiveKnowledgeItem(pause.service, id, 'decision', tenantId, undefined, actorId);
    await pause.read;

    await upsertDecision({ id, tenantId, title: 'Hold replay', status: 'accepted', rationale: 'New evidence' });
    pause.release();
    await expect(archiving).rejects.toMatchObject({ status: 409 });
    expect(await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'accepted', rationale: 'New evidence', revision: 2 });
  });

  it('does not restore over a concurrent agent decision update', async () => {
    const id = randomUUID();
    await db.decision.create({ data: { id, tenantId, title: 'Hold replay', status: 'accepted', rationale: 'Initial reason', scopeType: 'org', scopeId: tenantId } });
    await archiveKnowledgeItem(service, id, 'decision', tenantId, undefined, actorId);
    const pause = pausedDecisionRead();
    const restoring = restoreKnowledgeItem(pause.service, id, 'decision', tenantId, undefined, actorId);
    await pause.read;

    await upsertDecision({ id, tenantId, title: 'Hold replay', status: 'rejected', rationale: 'Evidence changed' });
    pause.release();
    await expect(restoring).rejects.toMatchObject({ status: 409 });
    expect(await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'rejected', rationale: 'Evidence changed', revision: 3 });
  });
});

describe('Knowledge task archive and MCP writes', () => {
  it('advances the resume version only when a task archive or restore changes state', async () => {
    const id = randomUUID();
    await db.task.create({ data: {
      id, tenantId, title: 'Review blocker', status: 'blocked',
      scopeType: 'individual', scopeId: actorId,
    } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ['owner'],
      scopes: ['brain.read'], iat: now, exp: now + 3600, jti: `archive-${id}` };
    const scope = { scopeType: 'individual', scopeId: actorId };
    const mcp = (tool: 'brain_resume_state' | 'brain_state_diff' | 'brain_handoff_state', input: Record<string, unknown> = {}) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });
    const start = (await mcp('brain_resume_state')).output as { stateVersion: string };
    const before = await individualStateVersion();
    await archiveKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 1n);
    const archived = (await mcp('brain_resume_state')).output as { stateVersion: string };
    const archiveEvent = await db.eventLog.findFirstOrThrow({
      where: { tenantId, eventType: 'knowledge.task_archived', sourceRef: `task://${id}` },
      select: { id: true },
    });
    expect(((await mcp('brain_state_diff', {
      fromVersion: start.stateVersion, toVersion: archived.stateVersion,
    })).output as { changes: Array<{ key: string }> }).changes.map((row) => row.key)).toEqual([archiveEvent.id]);
    expect(((await mcp('brain_handoff_state')).output as { openCommitments: Array<{ id: string }> })
      .openCommitments.some((row) => row.id === id)).toBe(false);
    await archiveKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 1n);
    await restoreKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 2n);
    const restored = (await mcp('brain_resume_state')).output as { stateVersion: string };
    const restoreEvent = await db.eventLog.findFirstOrThrow({
      where: { tenantId, eventType: 'knowledge.task_restored', sourceRef: `task://${id}` },
      select: { id: true },
    });
    expect(((await mcp('brain_state_diff', {
      fromVersion: archived.stateVersion, toVersion: restored.stateVersion,
    })).output as { changes: Array<{ key: string }> }).changes.map((row) => row.key)).toEqual([restoreEvent.id]);
    expect(((await mcp('brain_handoff_state')).output as { openCommitments: Array<{ id: string }> })
      .openCommitments.some((row) => row.id === id)).toBe(true);
    await restoreKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await individualStateVersion()).toBe(before + 2n);
  });

  it('returns a conflict when an agent completes a task between archive read and write', async () => {
    const id = randomUUID();
    await db.task.create({ data: { id, tenantId, title: 'Ship release', status: 'open', scopeType: 'org', scopeId: tenantId } });
    const pause = pausedTaskRead();
    const archiving = archiveKnowledgeItem(pause.service, id, 'task', tenantId, undefined, actorId);
    await pause.read;

    const done = { id, tenantId, title: 'Ship release', status: 'done', expectedRevision: 1 };
    await upsertTask(done, taskOperationOptions(done, actorId));
    pause.release();
    await expect(archiving).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'done', revision: 2, archivedFromStatus: null });
  });

  it('keeps the original status through a repeated archive and restore', async () => {
    const id = randomUUID();
    await db.task.create({ data: { id, tenantId, title: 'Review blocker', status: 'blocked', scopeType: 'org', scopeId: tenantId } });
    await archiveKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    await archiveKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'archived', archivedFromStatus: 'blocked', revision: 2 });
    await restoreKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    await restoreKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'blocked', archivedFromStatus: null, revision: 3 });
  });

  it('does not restore over a concurrent agent update', async () => {
    const id = randomUUID();
    await db.task.create({ data: { id, tenantId, title: 'Paused review', status: 'open', scopeType: 'org', scopeId: tenantId } });
    await archiveKnowledgeItem(service, id, 'task', tenantId, undefined, actorId);
    const pause = pausedTaskRead();
    const restoring = restoreKnowledgeItem(pause.service, id, 'task', tenantId, undefined, actorId);
    await pause.read;

    const blocked = { id, tenantId, title: 'Paused review', status: 'blocked', expectedRevision: 2 };
    await upsertTask(blocked, taskOperationOptions(blocked, actorId));
    pause.release();
    await expect(restoring).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'blocked', revision: 3 });
  });
});

describe('Knowledge task status and MCP writes', () => {
  it('rejects a removed member changing their private task status', async () => {
    const formerUserId = randomUUID();
    const id = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      await db.task.create({ data: { id, tenantId, title: 'Private status',
        status: 'open', scopeType: 'individual', scopeId: formerUserId } });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      await expect(updateKnowledgeTaskStatus(service, id, tenantId, {
        status: 'done', expectedRevision: 1, operationId: randomUUID(),
      }, undefined, formerUserId)).rejects.toMatchObject({ status: 403 });
      expect((await db.task.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id,
      } } })).status).toBe('open');
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('updates the task, search record, and revision through the browser write path', async () => {
    const id = randomUUID();
    const dueAt = new Date('2027-01-20T10:00:00.000Z');
    await db.task.create({ data: {
      id, tenantId, title: 'Review the blocker', status: 'open', scopeType: 'individual', scopeId: actorId,
      assigneeId: actorId, dueAt, sourceRef: 'test://browser', storedBy: actorId,
    } });
    const input = { status: 'blocked' as const, expectedRevision: 1, operationId: randomUUID() };
    const versionBefore = await individualStateVersion();

    const result = await updateKnowledgeTaskStatus(service, id, tenantId, input, undefined, actorId);
    expect(await individualStateVersion()).toBe(versionBefore + 1n);
    expect(result.metadata).toMatchObject({ status: 'blocked', revision: 2 });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'blocked', revision: 2, assigneeId: actorId, dueAt, sourceRef: 'test://browser' });
    await drainVectorOutbox({ tenantId });
    expect(await db.vectorRecord.findFirst({ where: { tenantId, sourceTable: 'tasks', sourceId: id } }))
      .toMatchObject({ chunkText: 'Review the blocker blocked' });
    expect(await db.eventLog.findMany({ where: { tenantId, eventType: 'knowledge.task_status_changed', sourceRef: `task://${id}` } }))
      .toMatchObject([{ actorId, payloadJson: {
        id, title: 'Review the blocker', summary: 'Review the blocker: open → blocked',
        fromStatus: 'open', toStatus: 'blocked', fromRevision: 1, toRevision: 2,
      } }]);
    const receipt = await db.continuityOperation.findFirstOrThrow({ where: {
      tenantId, targetType: 'task', targetId: id, action: 'task.upsert',
    } });
    expect(await db.eventLog.findFirstOrThrow({ where: { tenantId,
      eventType: 'knowledge.task_status_changed', resourceId: id } }))
      .toMatchObject({ kind: 'audit', operationKey: receipt.operationKey });

    await updateKnowledgeTaskStatus(service, id, tenantId, input, undefined, actorId);
    expect(await individualStateVersion()).toBe(versionBefore + 1n);
    expect((await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).revision).toBe(2);
    expect(await db.eventLog.count({ where: { tenantId, eventType: 'knowledge.task_status_changed', sourceRef: `task://${id}` } })).toBe(1);

    const done = {
      id, tenantId, title: 'Review the blocker', status: 'done', expectedRevision: 2,
      operationId: randomUUID(), assigneeId: actorId, dueAt: dueAt.toISOString(),
      sourceRef: 'test://browser', storedBy: actorId,
      scope: { scopeType: 'individual' as const, scopeId: actorId },
    };
    await writeTaskForPrincipal(done, { kind: 'agent', userId: actorId });
    const retried = await updateKnowledgeTaskStatus(service, id, tenantId, input, undefined, actorId);
    expect(retried.metadata).toMatchObject({ status: 'done', revision: 3 });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'done', revision: 3, storedBy: actorId });
  });

  it('rejects a stale browser status after an agent update', async () => {
    const id = randomUUID();
    await db.task.create({ data: { id, tenantId, title: 'Ship release', status: 'open', scopeType: 'individual', scopeId: actorId } });
    const done = { id, tenantId, title: 'Ship release', status: 'done', expectedRevision: 1,
      scope: { scopeType: 'individual' as const, scopeId: actorId } };
    await upsertTask(done, taskOperationOptions(done, actorId));

    await expect(updateKnowledgeTaskStatus(service, id, tenantId, {
      status: 'blocked', expectedRevision: 1, operationId: randomUUID(),
    }, undefined, actorId)).rejects.toMatchObject({ status: 409, response: { code: 'VERSION_CONFLICT' } });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'done', revision: 2 });
    expect(await db.eventLog.count({ where: { tenantId, eventType: 'knowledge.task_status_changed', sourceRef: `task://${id}` } })).toBe(0);
  });

  it('rolls back a timed-out browser write and accepts the identical retry after the lock clears', async () => {
    const id = randomUUID();
    await db.task.create({ data: {
      id, tenantId, title: 'Wait for concurrent writer', status: 'open',
      scopeType: 'individual', scopeId: actorId, storedBy: actorId,
    } });
    let signalLocked!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const blocker = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tasks WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
      signalLocked();
      await hold;
    }, { timeout: 30_000 });
    await locked;
    const unblockAfterTimeout = setTimeout(release, 8_000);
    const input = { status: 'blocked' as const, expectedRevision: 1, operationId: randomUUID() };
    const versionBefore = await individualStateVersion();
    try {
      await expect(updateKnowledgeTaskStatus(service, id, tenantId, input, undefined, actorId))
        .rejects.toMatchObject({ status: 503, message: expect.stringContaining('same operationId') });
      expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
        .toMatchObject({ status: 'open', revision: 1 });
      expect(await db.continuityOperation.count({ where: { tenantId,
        targetType: 'task', targetId: id } })).toBe(0);
      expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'tasks', sourceId: id } })).toBe(0);
      expect(await db.eventLog.count({ where: { tenantId, eventType: 'knowledge.task_status_changed', sourceRef: `task://${id}` } })).toBe(0);
      expect(await individualStateVersion()).toBe(versionBefore);
    } finally {
      clearTimeout(unblockAfterTimeout);
      release();
      await blocker;
    }

    const retried = await updateKnowledgeTaskStatus(service, id, tenantId, input, undefined, actorId);
    expect(retried.metadata).toMatchObject({ status: 'blocked', revision: 2 });
    expect(await db.continuityOperation.count({ where: { tenantId,
      targetType: 'task', targetId: id } })).toBe(1);
    expect(await db.eventLog.count({ where: { tenantId, eventType: 'knowledge.task_status_changed', sourceRef: `task://${id}` } })).toBe(1);
    expect(await individualStateVersion()).toBe(versionBefore + 1n);
  }, 15_000);

  it('rolls back the task and receipt if its audit event cannot be committed', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await db.task.create({ data: { id, tenantId, title: 'Audited task', status: 'open', scopeType: 'individual', scopeId: actorId } });
    const receipt = taskOperationOptions({ id, tenantId, title: '', status: 'blocked', expectedRevision: 1, operationId }, actorId);
    const auditKey = `audit:${createHash('sha256').update(JSON.stringify([
      receipt.operationKey, 'task', id, 'individual', actorId,
    ])).digest('hex')}`;
    const versionBefore = await individualStateVersion();
    await db.eventLog.create({ data: {
      id: randomUUID(), tenantId, scopeType: 'individual', scopeId: actorId,
      eventType: 'unrelated.test', actorId, idempotencyKey: auditKey,
    } });

    await expect(updateKnowledgeTaskStatus(service, id, tenantId, {
      status: 'blocked', expectedRevision: 1, operationId,
    }, undefined, actorId)).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } }))
      .toMatchObject({ status: 'open', revision: 1 });
    expect(await db.continuityOperation.count({ where: { tenantId,
      targetType: 'task', targetId: id } })).toBe(0);
    expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'tasks', sourceId: id } })).toBe(0);
    expect(await individualStateVersion()).toBe(versionBefore);
  });

  it('does not let another member change an individual task', async () => {
    const id = randomUUID();
    const otherUserId = randomUUID();
    await db.user.create({ data: { id: otherUserId, email: `${otherUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: otherUserId, tenantId, role: 'member' } });
    try {
      await db.task.create({ data: { id, tenantId, title: 'Private review', status: 'open', scopeType: 'individual', scopeId: actorId } });
      await expect(updateKnowledgeTaskStatus(service, id, tenantId, {
        status: 'done', expectedRevision: 1, operationId: randomUUID(),
      }, undefined, otherUserId)).rejects.toMatchObject({ status: 404 });
      expect((await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } })).revision).toBe(1);
    } finally {
      await db.userTenantMembership.delete({ where: { userId_tenantId: { userId: otherUserId, tenantId } } });
      await db.user.delete({ where: { id: otherUserId } });
    }
  });
});
