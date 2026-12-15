import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { commitConventionWrite, drainVectorOutbox, prepareConventionWrite, upsertFactForPrincipal, withContinuityClock } from '@one-brain/continuity-writes';
import { dispatchToolCall } from '../../../../mcp-server/src/index.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import { KnowledgeService } from './knowledge.service.js';
import { archiveKnowledgeItem, createKnowledgeItem, deleteKnowledgeItem, duplicateKnowledgeItem,
  restoreKnowledgeItem, updateKnowledgeItem } from './knowledge-mutations.js';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const service = { client: db } as PrismaService;
const knowledge = new KnowledgeService(service, {} as ContentCacheService);
const tenantId = `record-boundary-${randomUUID()}`;
const actorId = randomUUID();
const scope = { scopeType: 'individual' as const, scopeId: actorId };

async function stateVersion(): Promise<bigint> {
  const row = await db.workingState.findUnique({
    where: { tenantId_scopeType_scopeId_stateKey: { tenantId, ...scope, stateKey: 'last_event' } },
    select: { version: true },
  });
  return row?.version ?? 0n;
}

beforeAll(async () => {
  await db.$connect();
  await db.tenant.create({ data: { id: tenantId, name: 'Record boundary fixture' } });
  await db.user.create({ data: { id: actorId, email: `${actorId}@example.test` } });
  await db.userTenantMembership.create({ data: { userId: actorId, tenantId, role: 'owner' } });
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
  await db.userTenantMembership.deleteMany({ where: { tenantId } });
  await db.user.delete({ where: { id: actorId } });
  await db.tenant.delete({ where: { id: tenantId } });
  await db.$disconnect();
});

describe('web fact and convention continuity boundary', () => {
  it('uses the continuity clock to hide a newly superseded fact from web reads', async () => {
    const key = `clock.superseded.${randomUUID()}`;
    const original = await createKnowledgeItem(service, tenantId, actorId, {
      operationId: randomUUID(), type: 'fact', title: key,
      metadata: { value: 'Original' }, scopeType: 'org', scopeId: tenantId,
    });
    const before = await knowledge.getTree(tenantId, actorId);
    const beforeOrgCount = before.scopes.find((item) => item.scope === 'org')?.types
      .find((item) => item.type === 'fact')?.count;
    const advanced = new Date(Date.now() + 60_000);
    await withContinuityClock(() => advanced, async () => {
      const replacementId = `clock-${randomUUID()}`;
      await upsertFactForPrincipal({ id: replacementId, tenantId, key,
        valueJson: { value: 'Replacement' }, scope: { scopeType: 'org', scopeId: tenantId } },
      { kind: 'user', userId: actorId });
      const stored = await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: original.id } } });
      expect(stored.validUntil?.getTime()).toBe(advanced.getTime() - 1000);
      const items = await knowledge.getItems(tenantId, actorId, 'fact', 'org', key, 1, 100);
      expect(items.items.map((item) => item.id)).toEqual([replacementId]);
      const tree = await knowledge.getTree(tenantId, actorId);
      expect(tree.scopes.find((item) => item.scope === 'org')?.types
        .find((item) => item.type === 'fact')?.count).toBe(beforeOrgCount);
      const graph = await knowledge.getGraph(tenantId, actorId);
      expect(graph.nodes.some((node) => node.id === original.id)).toBe(false);
      expect(graph.nodes.some((node) => node.id === replacementId)).toBe(true);
    });
  });
  it('supersedes another current same-key fact when a web fact value changes', async () => {
    const key = `support.channel.${randomUUID()}`;
    const editedId = `fact-${randomUUID()}`;
    const connectorId = `src_fact_${randomUUID()}`;
    await db.fact.createMany({ data: [
      { id: editedId, tenantId, key, valueJson: { value: 'original' },
        scopeType: 'org', scopeId: tenantId, storedBy: actorId },
      { id: connectorId, tenantId, key, valueJson: { value: 'connector' },
        scopeType: 'org', scopeId: tenantId, storedBy: 'connection:fixture' },
    ] });
    await updateKnowledgeItem(service, editedId, 'fact', tenantId,
      { metadata: { value: 'edited' }, expectedRevision: 1, operationId: randomUUID() },
      undefined, undefined, actorId);
    const current = await db.fact.findMany({ where: { tenantId, key,
      archivedAt: null, validUntil: null }, select: { id: true, valueJson: true } });
    expect(current).toEqual([{ id: editedId, valueJson: { value: 'edited' } }]);
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: connectorId } } })).validUntil)
      .not.toBeNull();
  });
  it('links a web fact edit to the newest same-key fact it replaces', async () => {
    const key = `release.owner.${randomUUID()}`;
    const olderId = `fact-${randomUUID()}`;
    const editedId = `fact-${randomUUID()}`;
    const newerId = `fact-${randomUUID()}`;
    await db.fact.create({ data: { id: olderId, tenantId, key, valueJson: { value: 'older' },
      scopeType: 'org', scopeId: tenantId, storedBy: actorId,
      validUntil: new Date(Date.now() - 60_000) } });
    await db.fact.create({ data: { id: editedId, tenantId, key, valueJson: { value: 'edited' },
      scopeType: 'org', scopeId: tenantId, storedBy: actorId,
      supersedesFactId: olderId, linkedFactId: olderId, linkKind: 'supersedes' } });
    await db.fact.create({ data: { id: newerId, tenantId, key, valueJson: { value: 'newer' },
      scopeType: 'org', scopeId: tenantId, storedBy: actorId } });
    await updateKnowledgeItem(service, editedId, 'fact', tenantId,
      { metadata: { value: 'again' }, expectedRevision: 1, operationId: randomUUID() },
      undefined, undefined, actorId);
    expect(await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: editedId } },
      select: { supersedesFactId: true, linkedFactId: true, linkKind: true } }))
      .toEqual({ supersedesFactId: newerId, linkedFactId: newerId, linkKind: 'supersedes' });
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: newerId } } })).validUntil)
      .not.toBeNull();
  });
  it('replays a hard fact delete without losing its tombstone or advancing the scope', async () => {
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `hard.delete.${randomUUID()}`, metadata: { value: 'Private' },
    });
    const command = { expectedRevision: 1, operationId: randomUUID() };
    const before = await stateVersion();
    await deleteKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, command);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.fact.count({ where: { tenantId, id: fact.id } })).toBe(0);
    expect((await db.factRevision.findFirstOrThrow({ where: { tenantId, factId: fact.id },
      orderBy: { captureSeq: 'desc' } })).captureKind).toBe('delete');
    await deleteKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, command);
    expect(await stateVersion()).toBe(before + 1n);
    await expect(deleteKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId,
      { expectedRevision: 2, operationId: command.operationId }))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
    await expect(deleteKnowledgeItem(service, randomUUID(), 'fact', tenantId, undefined, actorId,
      command)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('rejects a former member hard-deleting their private fact', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId, email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId, tenantId, role: 'member' } });
    try {
      const fact = await createKnowledgeItem(service, tenantId, formerUserId, { operationId: randomUUID(),
        type: 'fact', title: `former.delete.${randomUUID()}`,
      });
      await db.userTenantMembership.delete({ where: { userId_tenantId: { userId: formerUserId, tenantId } } });
      await expect(deleteKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, formerUserId,
        { expectedRevision: 1, operationId: randomUUID() })).rejects.toMatchObject({ status: 403 });
      expect(await db.fact.count({ where: { tenantId, id: fact.id } })).toBe(1);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('deletes a reused fact ID in personal and org tenants as one operation', async () => {
    const personalTenantId = `personal-delete-${randomUUID()}`;
    const id = randomUUID();
    await db.tenant.create({ data: { id: personalTenantId, name: 'Personal deletion fixture' } });
    await db.userTenantMembership.create({ data: { userId: actorId, tenantId: personalTenantId,
      role: 'owner' } });
    try {
      await db.fact.createMany({ data: [
        { id, tenantId, key: `shared.${id}`, valueJson: { value: 'org' },
          scopeType: 'individual', scopeId: actorId },
        { id, tenantId: personalTenantId, key: `shared.${id}`, valueJson: { value: 'personal' },
          scopeType: 'individual', scopeId: actorId },
      ] });
      const beforeOrg = await stateVersion();
      const command = { expectedRevision: 1, operationId: randomUUID() };
      await deleteKnowledgeItem(service, id, 'fact', tenantId, personalTenantId, actorId, command);
      expect(await db.fact.count({ where: { id, tenantId: { in: [tenantId, personalTenantId] } } }))
        .toBe(0);
      expect(await stateVersion()).toBe(beforeOrg + 1n);
      expect((await db.workingState.findUniqueOrThrow({ where: {
        tenantId_scopeType_scopeId_stateKey: { tenantId: personalTenantId,
          scopeType: 'individual', scopeId: actorId, stateKey: 'last_event' },
      } })).version).toBe(1n);
      await deleteKnowledgeItem(service, id, 'fact', tenantId, personalTenantId, actorId, command);
      expect(await stateVersion()).toBe(beforeOrg + 1n);
    } finally {
      await db.eventLog.deleteMany({ where: { tenantId: personalTenantId } });
      await db.workingState.deleteMany({ where: { tenantId: personalTenantId } });
      await db.vectorRecord.deleteMany({ where: { tenantId: personalTenantId } });
      await db.fact.deleteMany({ where: { tenantId: personalTenantId } });
      await db.userTenantMembership.deleteMany({ where: { tenantId: personalTenantId } });
      await db.tenant.delete({ where: { id: personalTenantId } });
    }
  });

  it('replays a convention create and rejects changed content under its operation ID', async () => {
    const input = { type: 'convention', title: `create.rule.${randomUUID()}`,
      content: 'Review first', operationId: randomUUID() };
    const before = await stateVersion();
    const first = await createKnowledgeItem(service, tenantId, actorId, input);
    const second = await createKnowledgeItem(service, tenantId, actorId, input);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    await expect(createKnowledgeItem(service, tenantId, actorId,
      { ...input, content: 'Skip review' })).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('duplicates a convention with one audit event, one scope bump, and a stable retry', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: `duplicate.rule.${randomUUID()}`,
      content: 'Verify the source', operationId: randomUUID(),
    });
    const operationId = randomUUID();
    const before = await stateVersion();
    const first = await duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, operationId);
    expect(first.title).toBe(`${source.title} (copy)`);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.eventLog.count({ where: { tenantId,
      operationKey: `web:convention:duplicate:${operationId}`,
      eventType: 'knowledge.convention_created', resourceId: first.id } })).toBe(1);
    const second = await duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, operationId);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.convention.count({ where: { tenantId,
      key: `${source.title} (copy)` } })).toBe(1);
    await updateKnowledgeItem(service, source.id, 'convention', tenantId,
      { content: 'Changed after the copy', operationId: randomUUID() },
      undefined, undefined, actorId);
    const afterEdit = await stateVersion();
    expect((await duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, operationId)).id).toBe(first.id);
    expect(await stateVersion()).toBe(afterEdit);
    await db.convention.delete({ where: { id: source.id } });
    expect((await duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, operationId)).id).toBe(first.id);
    await expect(duplicateKnowledgeItem(service, first.id, 'convention', tenantId,
      actorId, undefined, operationId)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('rejects a convention duplicate when the source changes after preparation', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: `stale.duplicate.${randomUUID()}`,
      content: 'First value', operationId: randomUUID(),
    });
    const duplicateId = randomUUID();
    const operationKey = `web:convention:duplicate:${randomUUID()}`;
    const prepared = await prepareConventionWrite({ kind: 'convention.duplicate',
      tenantId, conventionId: duplicateId, sourceConventionId: source.id,
      operationKey, principal: { kind: 'user', userId: actorId } });
    await updateKnowledgeItem(service, source.id, 'convention', tenantId,
      { content: 'Second value', operationId: randomUUID() },
      undefined, undefined, actorId);
    const before = await stateVersion();
    await expect(commitConventionWrite(prepared)).rejects.toMatchObject({ code: 'STALE_PREPARE' });
    expect(await stateVersion()).toBe(before);
    expect(await db.convention.count({ where: { id: duplicateId } })).toBe(0);
    expect(await db.eventLog.count({ where: { tenantId, operationKey } })).toBe(0);
  });

  it('rejects a convention duplicate if its human copy key already exists', async () => {
    const key = `occupied.duplicate.${randomUUID()}`;
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: key, content: 'Source', operationId: randomUUID(),
    });
    await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: `${key} (copy)`, content: 'Existing',
      operationId: randomUUID(),
    });
    const before = await stateVersion();
    await expect(duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, randomUUID())).rejects.toMatchObject({ status: 409,
      response: { code: 'VERSION_CONFLICT' } });
    expect(await stateVersion()).toBe(before);
    expect(await db.convention.count({ where: { tenantId,
      key: `${key} (copy)` } })).toBe(1);
  });

  it('reports a reused convention duplication key as an idempotency conflict', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: `reused.duplicate.${randomUUID()}`,
      content: 'Source', operationId: randomUUID(),
    });
    const operationId = randomUUID();
    await db.continuityOperation.create({ data: { tenantId,
      operationKey: `web:convention:duplicate:${operationId}`,
      principalType: 'user', principalId: actorId,
      action: 'convention.create', targetType: 'convention', targetId: randomUUID(),
      payloadHash: 'different', resultJson: {} } });
    const before = await stateVersion();
    await expect(duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
      actorId, undefined, operationId)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await stateVersion()).toBe(before);
  });

  it('rejects a former member duplicating their private convention', async () => {
    const formerUserId = randomUUID();
    await db.user.create({ data: { id: formerUserId,
      email: `${formerUserId}@example.test` } });
    await db.userTenantMembership.create({ data: { userId: formerUserId,
      tenantId, role: 'member' } });
    try {
      const source = await createKnowledgeItem(service, tenantId, formerUserId, {
        type: 'convention', title: `former.duplicate.${randomUUID()}`,
        content: 'Private rule', operationId: randomUUID(),
      });
      await db.userTenantMembership.delete({ where: { userId_tenantId: {
        userId: formerUserId, tenantId,
      } } });
      const before = await stateVersion();
      await expect(duplicateKnowledgeItem(service, source.id, 'convention', tenantId,
        formerUserId, undefined, randomUUID())).rejects.toMatchObject({ status: 403 });
      expect(await stateVersion()).toBe(before);
      expect(await db.convention.count({ where: { tenantId,
        key: `${source.title} (copy)` } })).toBe(0);
    } finally {
      await db.userTenantMembership.deleteMany({ where: { userId: formerUserId, tenantId } });
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('does not replay an old convention edit over a newer one', async () => {
    const convention = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'convention', title: `edit.rule.${randomUUID()}`, content: 'Original',
    });
    const first = { content: 'First change', operationId: randomUUID() };
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId, first,
      undefined, undefined, actorId);
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId,
      { content: 'Second change', operationId: randomUUID() }, undefined, undefined, actorId);
    const beforeReplay = await stateVersion();
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId, first,
      undefined, undefined, actorId);
    expect(await stateVersion()).toBe(beforeReplay);
    expect((await db.convention.findUniqueOrThrow({ where: { id: convention.id } })).value)
      .toBe('Second change');
  });

  it('replays a convention edit after deletion without recreating the convention', async () => {
    const convention = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: `deleted.rule.${randomUUID()}`,
      content: 'Original', operationId: randomUUID(),
    });
    const edit = { content: 'Edited', operationId: randomUUID() };
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId, edit,
      undefined, undefined, actorId);
    await deleteKnowledgeItem(service, convention.id, 'convention', tenantId,
      undefined, actorId, { operationId: randomUUID() });
    const beforeReplay = await stateVersion();
    const beforeEvents = await db.eventLog.count({ where: { tenantId } });
    const beforeHistory = await db.conventionRevision.count({ where: {
      tenantId, conventionId: convention.id } });
    const replay = await updateKnowledgeItem(service, convention.id, 'convention', tenantId,
      edit, undefined, undefined, actorId);
    expect(replay.id).toBe(convention.id);
    expect(await db.convention.count({ where: { id: convention.id } })).toBe(0);
    expect(await stateVersion()).toBe(beforeReplay);
    expect(await db.eventLog.count({ where: { tenantId } })).toBe(beforeEvents);
    expect(await db.conventionRevision.count({ where: {
      tenantId, conventionId: convention.id } })).toBe(beforeHistory);
    const createRetry = await createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: convention.title, content: 'Edited',
      scopeType: 'individual', scopeId: actorId, operationId: edit.operationId,
    });
    expect(createRetry.id).toBe(convention.id);
    expect(await db.convention.count({ where: { tenantId, key: convention.title } })).toBe(0);
    expect(await stateVersion()).toBe(beforeReplay);
    await expect(createKnowledgeItem(service, tenantId, actorId, {
      type: 'convention', title: convention.title, content: 'Changed payload',
      scopeType: 'individual', scopeId: actorId, operationId: edit.operationId,
    })).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
    await expect(updateKnowledgeItem(service, convention.id, 'convention', tenantId,
      { ...edit, content: 'Changed payload' }, undefined, undefined, actorId))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('keeps connector ownership when a convention edit changes nothing', async () => {
    const id = randomUUID();
    const source = `source://fixture/${id}`;
    await db.convention.create({ data: { id, tenantId, scopeType: 'org', scopeId: tenantId,
      key: `no.change.${id}`, value: 'Keep review', source } });
    const before = await stateVersion();
    await updateKnowledgeItem(service, id, 'convention', tenantId,
      { content: 'Keep review', operationId: randomUUID() }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before);
    expect((await db.convention.findUniqueOrThrow({ where: { id } })).source).toBe(source);
  });

  it('lets a person edit a connector convention beside a same-key human rule', async () => {
    const id = randomUUID();
    const key = `shared.rule.${id}`;
    await db.convention.createMany({ data: [
      { id, tenantId, scopeType: 'org', scopeId: tenantId,
        key, value: 'Imported', source: `source://fixture/${id}` },
      { id: randomUUID(), tenantId, scopeType: 'org', scopeId: tenantId,
        key, value: 'Human rule', source: 'web-ui' },
    ] });
    await updateKnowledgeItem(service, id, 'convention', tenantId,
      { content: 'Reviewed by a person', operationId: randomUUID() }, undefined, undefined, actorId);
    expect((await db.convention.findUniqueOrThrow({ where: { id } })).source)
      .toBe(`web-ui:detached:${id}`);
    expect(await db.convention.count({ where: { tenantId, scopeType: 'org',
      scopeId: tenantId, key, source: 'web-ui', value: 'Human rule' } })).toBe(1);
  });
  it('removes an archived fact vector and restores it with revisioned receipts', async () => {
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `lifecycle.${randomUUID()}`, metadata: { value: 'Visible' },
    });
    const archive = { expectedRevision: 1, operationId: randomUUID() };
    const before = await stateVersion();
    await archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 1n);
    expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'facts',
      sourceId: fact.id } })).toBe(0);
    await archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 1n);
    const restore = { expectedRevision: 2, operationId: randomUUID() };
    await restoreKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 2n);
    await drainVectorOutbox({ tenantId });
    expect(await db.vectorRecord.count({ where: { tenantId, sourceTable: 'facts',
      sourceId: fact.id } })).toBe(1);
    await restoreKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 2n);
    await expect(archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId,
      { expectedRevision: 1, operationId: randomUUID() }))
      .rejects.toMatchObject({ status: 409, response: { code: 'VERSION_CONFLICT' } });
  });
  it('duplicates a fact with a vector, one scope version, and a stable retry receipt', async () => {
    const source = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `duplicate.${randomUUID()}`, metadata: { value: 'Copied value' },
    });
    const operationId = randomUUID();
    const before = await stateVersion();
    const first = await duplicateKnowledgeItem(service, source.id, 'fact', tenantId, actorId,
      undefined, operationId);
    expect(first.title).toBe(`${source.title} (copy)`);
    expect(await stateVersion()).toBe(before + 1n);
    await drainVectorOutbox({ tenantId });
    const afterDrain = await stateVersion();
    expect(await db.vectorRecord.findMany({ where: {
      tenantId, sourceTable: 'facts', sourceId: first.id,
    } })).toHaveLength(1);
    expect(await db.eventLog.count({ where: {
      tenantId, operationKey: `web:fact:duplicate:${operationId}`,
      eventType: 'knowledge.fact_created', resourceId: first.id,
    } })).toBe(1);
    const second = await duplicateKnowledgeItem(service, source.id, 'fact', tenantId, actorId,
      undefined, operationId);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(afterDrain);
    expect(await db.fact.count({ where: { tenantId, key: `${source.title} (copy)` } })).toBe(1);
    await updateKnowledgeItem(service, source.id, 'fact', tenantId,
      { metadata: { value: 'Later source value' }, expectedRevision: 1,
        operationId: randomUUID() }, undefined, undefined, actorId);
    const replay = await duplicateKnowledgeItem(service, source.id, 'fact', tenantId, actorId,
      undefined, operationId);
    expect(replay.id).toBe(first.id);
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: first.id } } })).valueJson)
      .toEqual({ value: 'Copied value' });
    await db.fact.delete({ where: { tenantId_id: { tenantId, id: source.id } } });
    const afterDelete = await duplicateKnowledgeItem(service, source.id, 'fact', tenantId, actorId,
      undefined, operationId);
    expect(afterDelete.id).toBe(first.id);
    await expect(duplicateKnowledgeItem(service, first.id, 'fact', tenantId, actorId,
      undefined, operationId)).rejects.toMatchObject({ status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' } });
  });
  it('returns the same web fact after retrying one create operation', async () => {
    const input = { type: 'fact', title: `retry.create.${randomUUID()}`,
      metadata: { value: 'Stable' }, operationId: randomUUID() };
    const first = await createKnowledgeItem(service, tenantId, actorId, input);
    const version = await stateVersion();
    const second = await createKnowledgeItem(service, tenantId, actorId, input);
    expect(second.id).toBe(first.id);
    expect(await stateVersion()).toBe(version);
    expect(await db.fact.count({ where: { tenantId, key: input.title } })).toBe(1);
    await expect(createKnowledgeItem(service, tenantId, actorId, {
      ...input, metadata: { value: 'Changed' },
    })).rejects.toMatchObject({ status: 409, response: {
      code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('shows only the newest web-created fact for a key in one scope', async () => {
    const key = `billing.provider.${randomUUID()}`;
    const first = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: key, metadata: { value: 'First' }, scopeType: 'org', scopeId: tenantId,
    });
    const second = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: key, metadata: { value: 'Second' }, scopeType: 'org', scopeId: tenantId,
    });
    const page = await knowledge.getItems(tenantId, actorId, 'fact', undefined, undefined, 1, 100);
    expect(page.items.filter((item) => item.title === key).map((item) => item.id)).toEqual([second.id]);
    expect(first.id).not.toBe(second.id);
  });

  it('rejects a web fact edit without the revision the user saw', async () => {
    const id = randomUUID();
    await db.fact.create({ data: { id, tenantId, key: `review.${id}`,
      valueJson: { value: 'Initial' }, scopeType: 'individual', scopeId: actorId } });
    await expect(updateKnowledgeItem(service, id, 'fact', tenantId,
      { operationId: randomUUID(), metadata: { value: 'Changed' } }, undefined, undefined, actorId))
      .rejects.toMatchObject({ status: 400 });
  });

  it('saves text edited in the web fact preview', async () => {
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `preview.${randomUUID()}`, metadata: { value: 'Initial' },
    });
    const updated = await updateKnowledgeItem(service, fact.id, 'fact', tenantId,
      { content: 'Revised', expectedRevision: 1, operationId: randomUUID() },
      undefined, undefined, actorId);
    expect(updated.metadata.valueJson).toEqual({ value: 'Revised' });
    expect(updated.metadata.revision).toBe(2);
    const page = await knowledge.getItems(tenantId, actorId, 'fact', undefined, undefined, 1, 100);
    expect(page.items.find((item) => item.id === fact.id)?.metadata.valueJson)
      .toEqual({ value: 'Revised' });
  });

  it('accepts an identical retry of a completed web fact edit', async () => {
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `retry.${randomUUID()}`, metadata: { value: 'Initial' },
    });
    const input = { metadata: { value: 'Changed' }, expectedRevision: 1,
      operationId: randomUUID() };
    await updateKnowledgeItem(service, fact.id, 'fact', tenantId, input,
      undefined, undefined, actorId);
    const version = await stateVersion();
    await updateKnowledgeItem(service, fact.id, 'fact', tenantId, input,
      undefined, undefined, actorId);
    expect(await stateVersion()).toBe(version);
    await expect(updateKnowledgeItem(service, fact.id, 'fact', tenantId,
      { ...input, metadata: { value: 'Different' } }, undefined, undefined, actorId))
      .rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await db.fact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: fact.id }
    } })).revision).toBe(2);
  });

  it('replays a web fact edit after another writer supersedes that fact', async () => {
    const key = `pricing.tier.${randomUUID()}`;
    const fact = await createKnowledgeItem(service, tenantId, actorId, {
      operationId: randomUUID(), type: 'fact', title: key,
      metadata: { value: 'Initial' }, scopeType: 'org', scopeId: tenantId,
    });
    const input = { metadata: { value: 'Edited' }, expectedRevision: 1,
      operationId: randomUUID() };
    const first = await updateKnowledgeItem(service, fact.id, 'fact', tenantId, input,
      undefined, undefined, actorId);
    await upsertFactForPrincipal({ id: `ing-${randomUUID()}`, tenantId, key,
      valueJson: { value: 'Newer' }, scope: { scopeType: 'org', scopeId: tenantId } },
    { kind: 'user', userId: actorId });
    const version = await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId,
        scopeType: 'org', scopeId: tenantId, stateKey: 'last_event' },
    } });
    const retry = await updateKnowledgeItem(service, fact.id, 'fact', tenantId, input,
      undefined, undefined, actorId);
    expect(retry).toEqual(first);
    expect((await db.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId,
        scopeType: 'org', scopeId: tenantId, stateKey: 'last_event' },
    } })).version).toBe(version.version);
    expect((await db.fact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: fact.id },
    } })).validUntil).not.toBeNull();
  });

  it('rejects a former member creating a private fact after membership removal', async () => {
    const formerUserId = randomUUID();
    const key = `former.${randomUUID()}`;
    await db.user.create({ data: { id: formerUserId, email: `${formerUserId}@example.test` } });
    try {
      await expect(createKnowledgeItem(service, tenantId, formerUserId, { operationId: randomUUID(),
        type: 'fact', title: key, metadata: { value: 'Private' },
      })).rejects.toMatchObject({ status: 403 });
      expect(await db.fact.count({ where: { tenantId, key } })).toBe(0);
    } finally {
      await db.user.delete({ where: { id: formerUserId } });
    }
  });

  it('transfers connector record ownership when a person edits it', async () => {
    const factId = randomUUID();
    const conventionId = randomUUID();
    await db.fact.create({ data: { id: factId, tenantId, scopeType: 'org', scopeId: tenantId,
      key: 'human.override.fact', valueJson: { value: 'Imported' },
      sourceRef: 'source://fake/edit', storedBy: 'connection:fixture' } });
    await db.convention.create({ data: { id: conventionId, tenantId,
      scopeType: 'org', scopeId: tenantId, key: 'human.override.rule',
      value: 'Imported', source: 'source://fake/edit', category: 'ingested' } });
    await updateKnowledgeItem(service, factId, 'fact', tenantId,
      { metadata: { value: 'Reviewed by human' }, expectedRevision: 1,
        operationId: randomUUID() }, undefined, undefined, actorId);
    await updateKnowledgeItem(service, conventionId, 'convention', tenantId,
      { operationId: randomUUID(), content: 'Reviewed by human' }, undefined, undefined, actorId);
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: factId } } })).storedBy)
      .toBe(actorId);
    expect((await db.convention.findUniqueOrThrow({ where: { id: conventionId } })).source)
      .toBe(`web-ui:detached:${conventionId}`);

    const archivedFactId = randomUUID();
    const archivedDecisionId = randomUUID();
    const archivedTaskId = randomUUID();
    const archivedConventionId = randomUUID();
    await db.fact.create({ data: { id: archivedFactId, tenantId, scopeType: 'org', scopeId: tenantId,
      key: 'human.archive.fact', valueJson: { value: 'Imported' },
      sourceRef: 'source://fake/archive', storedBy: 'connection:fixture' } });
    await db.decision.create({ data: { id: archivedDecisionId, tenantId, scopeType: 'org', scopeId: tenantId,
      title: 'Human archive decision', status: 'open',
      sourceRef: 'source://fake/archive', storedBy: 'connection:fixture' } });
    await db.task.create({ data: { id: archivedTaskId, tenantId, scopeType: 'org', scopeId: tenantId,
      title: 'Human archive task', status: 'open',
      sourceRef: 'source://fake/archive', storedBy: 'connection:fixture' } });
    await db.convention.create({ data: { id: archivedConventionId, tenantId,
      scopeType: 'org', scopeId: tenantId, key: 'human.archive.rule',
      value: 'Imported', source: 'source://fake/archive', category: 'ingested' } });
    for (const [id, type] of [[archivedFactId, 'fact'], [archivedDecisionId, 'decision'],
      [archivedTaskId, 'task'], [archivedConventionId, 'convention']] as const) {
      await archiveKnowledgeItem(service, id, type, tenantId, undefined, actorId,
        type === 'fact' ? { expectedRevision: 1, operationId: randomUUID() }
          : type === 'convention' ? { operationId: randomUUID() }
            : { expectedRevision: 1, operationId: randomUUID() });
    }
    expect((await db.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: archivedFactId } } })).storedBy)
      .toBe(actorId);
    expect((await db.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: archivedDecisionId } } })).storedBy)
      .toBe(actorId);
    expect((await db.task.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: archivedTaskId } } })).storedBy)
      .toBe(actorId);
    expect((await db.convention.findUniqueOrThrow({ where: { id: archivedConventionId } })).source)
      .toBe(`web-ui:detached:${archivedConventionId}`);
  });

  it('versions fact create, edit, archive, and restore with fresh MCP state', async () => {
    const before = await stateVersion();
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: 'Provider', metadata: { value: 'Alpha' },
    });
    expect(await stateVersion()).toBe(before + 1n);
    await drainVectorOutbox({ tenantId });
    expect((await db.vectorRecord.findFirst({ where: { tenantId, sourceTable: 'facts', sourceId: fact.id } }))?.chunkText)
      .toContain('Alpha');
    await updateKnowledgeItem(service, fact.id, 'fact', tenantId, { metadata: { value: 'Beta' },
      expectedRevision: 1, operationId: randomUUID() }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 2n);
    await drainVectorOutbox({ tenantId });
    expect((await db.vectorRecord.findFirst({ where: { tenantId, sourceTable: 'facts', sourceId: fact.id } }))?.chunkText)
      .toContain('Beta');
    await updateKnowledgeItem(service, fact.id, 'fact', tenantId, { metadata: { value: 'Beta' },
      expectedRevision: 2, operationId: randomUUID() }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 2n);
    const archive = { expectedRevision: 2, operationId: randomUUID() };
    await archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 3n);
    await archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 3n);
    const restore = { expectedRevision: 3, operationId: randomUUID() };
    await restoreKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 4n);
    await restoreKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 4n);

    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ['owner'], scopes: ['brain.read'],
      iat: now, exp: now + 3600, jti: `record-boundary-${fact.id}` };
    const resume = (await dispatchToolCall({ tool: 'brain_resume_state', input: { tenantId, scope } }, undefined, { claims }))
      .output as { stateVersion: string };
    const diff = (await dispatchToolCall({ tool: 'brain_state_diff', input: {
      tenantId, scope, fromVersion: `individual:${actorId}:v${before}`, toVersion: resume.stateVersion,
    } }, undefined, { claims })).output as { changes: Array<{ key: string }> };
    const events = await db.eventLog.findMany({ where: { tenantId, sourceRef: `fact://${fact.id}` }, select: { id: true } });
    expect(diff.changes.map((row) => row.key).sort()).toEqual(events.map((row) => row.id).sort());
    expect(events).toHaveLength(4);
  });

  it('versions convention create, edit, archive, and restore without enforcing archived text', async () => {
    const before = await stateVersion();
    await db.convention.create({ data: {
      id: randomUUID(), tenantId, scopeType: 'org', scopeId: tenantId,
      key: 'deploy.review', value: 'Team default', source: 'fixture',
    } });
    const convention = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'convention', title: 'deploy.review', content: 'Require approval',
    });
    expect(await stateVersion()).toBe(before + 1n);
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId, { operationId: randomUUID(), content: 'Require two approvals' }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 2n);
    await updateKnowledgeItem(service, convention.id, 'convention', tenantId, { operationId: randomUUID(), content: 'Require two approvals' }, undefined, undefined, actorId);
    expect(await stateVersion()).toBe(before + 2n);
    const archive = { operationId: randomUUID() };
    await archiveKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 3n);
    expect(await db.convention.findUniqueOrThrow({ where: { id: convention.id }, select: { value: true, archivedAt: true } }))
      .toMatchObject({ value: 'Require two approvals', archivedAt: expect.any(Date) });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ['owner'], scopes: ['brain.read'],
      iat: now, exp: now + 3600, jti: `record-boundary-${convention.id}` };
    const archived = (await dispatchToolCall({ tool: 'brain_handoff_state', input: { tenantId, scope } }, undefined, { claims }))
      .output as { conventions: Array<{ key: string; value: string }> };
    expect(archived.conventions).toContainEqual(expect.objectContaining({ key: 'deploy.review', value: 'Team default' }));
    expect((await knowledge.getItems(tenantId, actorId, 'convention', undefined, undefined, 1, 20))
      .items.some((row) => row.id === convention.id)).toBe(false);
    await archiveKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, archive);
    expect(await stateVersion()).toBe(before + 3n);
    const restore = { operationId: randomUUID() };
    await restoreKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 4n);
    await restoreKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(before + 4n);
    const restored = (await dispatchToolCall({ tool: 'brain_handoff_state', input: { tenantId, scope } }, undefined, { claims }))
      .output as { conventions: Array<{ key: string; value: string }> };
    expect(restored.conventions).toContainEqual(expect.objectContaining({ key: 'deploy.review', value: 'Require two approvals' }));
    expect((await knowledge.getItems(tenantId, actorId, 'convention', undefined, undefined, 1, 20))
      .items.some((row) => row.id === convention.id)).toBe(true);
  });

  it('does not replay an old convention restore over a later archive', async () => {
    const convention = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'convention', title: `retry.rule.${randomUUID()}`, content: 'Review first',
    });
    await archiveKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId,
      { expectedRevision: 0, operationId: randomUUID() });
    const restore = { expectedRevision: 0, operationId: randomUUID() };
    await restoreKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, restore);
    await archiveKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId,
      { expectedRevision: 0, operationId: randomUUID() });
    const beforeReplay = await stateVersion();
    await restoreKnowledgeItem(service, convention.id, 'convention', tenantId, undefined, actorId, restore);
    expect(await stateVersion()).toBe(beforeReplay);
    expect((await db.convention.findUniqueOrThrow({ where: { id: convention.id } })).archivedAt)
      .toBeInstanceOf(Date);
  });

  it('searches the current web-edited fact beyond the recency window and omits its archived vector', async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const oldValue = `oldprovider${suffix}`;
    const currentValue = `currentprovider${suffix}`;
    const fact = await createKnowledgeItem(service, tenantId, actorId, { operationId: randomUUID(),
      type: 'fact', title: `provider.${suffix}`, metadata: { value: oldValue },
    });
    await updateKnowledgeItem(service, fact.id, 'fact', tenantId, {
      metadata: { value: currentValue }, expectedRevision: 1, operationId: randomUUID(),
    }, undefined, undefined, actorId);
    await db.fact.update({
      where: { tenantId_id: { tenantId, id: fact.id } },
      data: { updatedAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) },
    });
    await db.fact.createMany({ data: Array.from({ length: 80 }, (_, index) => ({
      id: randomUUID(), tenantId, scopeType: 'individual', scopeId: actorId,
      key: `noise.${suffix}.${index}`, valueJson: { value: `unrelated-${index}` }, storedBy: actorId,
    })) });

    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: actorId, tenant_id: tenantId, roles: ['owner'], scopes: ['brain.read'],
      iat: now, exp: now + 3600, jti: `search-${suffix}` };
    const search = async () => (await dispatchToolCall({ tool: 'brain_search', input: {
      tenantId, query: currentValue, limit: 5,
    } }, undefined, { claims })).output as { hits: Array<{ id: string; type: string; text: string }> };
    const currentHits = (await search()).hits.filter((hit) => hit.type === 'fact' && hit.id === fact.id);
    expect(currentHits).toHaveLength(1);
    expect(currentHits[0].text).toContain(currentValue);
    expect(currentHits[0].text).not.toContain(oldValue);

    await archiveKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId,
      { expectedRevision: 2, operationId: randomUUID() });
    expect((await search()).hits.some((hit) => hit.type === 'fact' && hit.id === fact.id)).toBe(false);
    await restoreKnowledgeItem(service, fact.id, 'fact', tenantId, undefined, actorId,
      { expectedRevision: 3, operationId: randomUUID() });
    expect((await search()).hits.some((hit) => hit.type === 'fact' && hit.id === fact.id)).toBe(true);
  });
});
