import { Logger, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { parseSkillFrontmatter } from '@one-brain/ingest-service';
import { authorizeWriteScope, commit, commitConventionLifecycle, commitConventionWrite,
  ContinuityWriteError, hash, readCommitReceipt, replayCommitReceipt,
  commitArtifactCreate, commitArtifactDelete, commitArtifactDuplicate,
  commitArtifactLifecycle, commitArtifactTransfer, commitArtifactUpdate,
  commitBulkDelete, commitRecord, commitRecordDelete,
  commitRecordLifecycle, commitTransfer,
  prepare, prepareBulkDelete, prepareConventionLifecycle,
  dispatchArtifactOutbox, prepareArtifactCreate, prepareArtifactDelete,
  prepareArtifactDuplicate,
  prepareArtifactLifecycle, prepareArtifactTransfer,
  prepareArtifactUpdate,
  prepareConventionWrite, prepareRecordDelete,
  prepareRecordLifecycle, prepareTaskStatusUpdate,
  prepareTransfer, queueArtifactStorageCleanup, releaseArtifactStorageCleanup,
  upsertFactForPrincipal,
  type BulkDeleteItem, type FactInput } from '@one-brain/continuity-writes';
import type { KnowledgeTaskStatusUpdate } from '@one-brain/contracts';
import { enqueueArtifactIndexJob, type IndexEnqueuer } from './index-enqueuer.js';
import { deleteObject, putObject, getObjectBuffer } from '@one-brain/storage';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import type { KnowledgeItemDto, CreateKnowledgeItemDto, UpdateKnowledgeItemDto } from './dto/knowledge.dto.js';
import { throwContinuityHttpError } from './continuity-http-error.js';
import { resolveTenantIds, resolveWriteTenantId, classifyTenantOrigin } from './tenant-resolution.js';
import { artifactRefKey, syncedSourceUrls } from './synced-sources.js';

const ARTIFACT_TYPES = new Set(['skill', 'doc', 'data', 'template', 'persona']);
const TYPE_ALIASES: Record<string, string> = { skills: 'skill', docs: 'doc' };

function normalizeType(type: string): string {
  return TYPE_ALIASES[type] ?? type;
}

function isArtifactType(type: string): boolean {
  return ARTIFACT_TYPES.has(type);
}

function duplicateRecordId(type: 'fact' | 'convention' | 'artifact', tenantId: string,
  userId: string, operationId: string): string {
  return `web_${type}_${createHash('sha256').update(JSON.stringify([
    tenantId, userId, 'duplicate', operationId,
  ])).digest('hex').slice(0, 24)}`;
}

export function assertScopeAccess(
  row: { scopeType?: string | null; scopeId?: string | null } | null | undefined,
  requesterId: string | undefined,
): void {
  if (!row || !requesterId) return;
  if (row.scopeType === 'individual' && row.scopeId !== requesterId) {
    throw new NotFoundException('Knowledge item not found');
  }
}

type MembershipReader = Pick<Prisma.TransactionClient, 'userTenantMembership'>;

async function assertCanWriteScope(
  db: MembershipReader,
  tenantId: string,
  scopeType: string,
  scopeId: string,
  requesterId: string,
): Promise<void> {
  if (scopeType === 'individual') {
    if (scopeId !== requesterId) throw new NotFoundException('Knowledge item not found');
    return;
  }
  if (scopeType !== 'org') throw new BadRequestException('Invalid knowledge scope');
  const membership = await db.userTenantMembership.findUnique({
    where: { userId_tenantId: { userId: requesterId, tenantId } },
    select: { role: true },
  });
  if (membership?.role !== 'owner' && membership?.role !== 'admin') {
    throw new ForbiddenException('Only owners and admins can change organization knowledge');
  }
}

async function assertCanMutateItem(
  prisma: PrismaService,
  row: { tenantId: string; scopeType: string; scopeId: string } | null | undefined,
  requesterId?: string,
): Promise<void> {
  assertScopeAccess(row, requesterId);
  if (row && requesterId) {
    await assertCanWriteScope(prisma.client, row.tenantId, row.scopeType, row.scopeId, requesterId);
  }
}

async function assertLifecycleItem(
  prisma: PrismaService,
  row: { tenantId: string; scopeType: string; scopeId: string } | null | undefined,
  requesterId?: string,
): Promise<void> {
  if (!row) throw new NotFoundException('Knowledge item not found');
  await assertCanMutateItem(prisma, row, requesterId);
}

function rethrowContinuityError(error: unknown): never {
  throwContinuityHttpError(error);
}

export async function getKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, contentCache?: ContentCacheService, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds }, artifactType: type } });
    if (!a) throw new NotFoundException('Knowledge item not found');
    assertScopeAccess(a, requesterId);
    const ref = { tenantId: a.tenantId, artifactId: a.id };
    const sourceUrl = (await syncedSourceUrls(prisma, [ref])).get(artifactRefKey(ref));

    let fullContent = a.description ?? '';
    if (contentCache && a.storageKey) {
      try {
        fullContent = await contentCache.getContent(a.storageKey);
      } catch (error) {
        console.warn('[knowledge] content cache read failed', error);
      }
    }

    return {
      id: a.id, type: a.artifactType, title: a.name,
      summary: a.description?.slice(0, 200) ?? '',
      content: fullContent,
      scope: { type: a.scopeType, id: a.scopeId },
      tenantOrigin: classifyTenantOrigin(a.tenantId, personalTenantId),
      createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(),
      metadata: { visibility: a.visibility, parsedMeta: a.parsedMeta,
        ...(sourceUrl ? { externalUrl: sourceUrl } : {}) },
    };
  }

  switch (type) {
    case 'fact': {
      const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!f) throw new NotFoundException('Knowledge item not found');
      assertScopeAccess(f, requesterId);
      return {
        id: f.id, type: 'fact', title: f.key,
        summary: JSON.stringify(f.valueJson ?? ''),
        scope: { type: f.scopeType, id: f.scopeId },
        tenantOrigin: classifyTenantOrigin(f.tenantId, personalTenantId),
        createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString(),
        metadata: { valueJson: f.valueJson, confidence: f.confidence?.toNumber() ?? null,
          category: f.category, revision: f.revision },
      };
    }
    case 'decision': {
      const d = await prisma.client.decision.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!d) throw new NotFoundException('Knowledge item not found');
      assertScopeAccess(d, requesterId);
      return {
        id: d.id, type: 'decision', title: d.title,
        summary: d.rationale ?? '',
        scope: { type: d.scopeType, id: d.scopeId },
        tenantOrigin: classifyTenantOrigin(d.tenantId, personalTenantId),
        createdAt: d.createdAt.toISOString(), updatedAt: d.createdAt.toISOString(),
        metadata: { rationale: d.rationale, status: d.status, revision: d.revision },
      };
    }
    case 'task': {
      const t = await prisma.client.task.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!t) throw new NotFoundException('Knowledge item not found');
      assertScopeAccess(t, requesterId);
      return {
        id: t.id, type: 'task', title: t.title,
        summary: `Status: ${t.status ?? 'open'}`,
        scope: { type: t.scopeType, id: t.scopeId },
        tenantOrigin: classifyTenantOrigin(t.tenantId, personalTenantId),
        createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
        metadata: { status: t.status, revision: t.revision, assigneeId: t.assigneeId, dueAt: t.dueAt?.toISOString() ?? null },
      };
    }
    case 'convention': {
      const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!c) throw new NotFoundException('Knowledge item not found');
      assertScopeAccess(c, requesterId);
      return {
        id: c.id, type: 'convention', title: c.key,
        summary: c.value,
        scope: { type: c.scopeType, id: c.scopeId },
        tenantOrigin: classifyTenantOrigin(c.tenantId, personalTenantId),
        createdAt: c.updatedAt.toISOString(), updatedAt: c.updatedAt.toISOString(),
        metadata: { source: c.source, value: c.value },
      };
    }
    default: throw new BadRequestException(`Unknown type: ${type}`);
  }
}

export async function createKnowledgeItem(prisma: PrismaService, tenantId: string, userId: string, input: CreateKnowledgeItemDto, personalTenantId?: string, enqueueIndex: IndexEnqueuer = enqueueArtifactIndexJob): Promise<KnowledgeItemDto> {
  const type = normalizeType(input.type);
  const scopeType = input.scopeType ?? 'individual';
  const scopeId = input.scopeId ?? (scopeType === 'org' ? tenantId : userId);
  const effectiveTenantId = resolveWriteTenantId(tenantId, personalTenantId, scopeType);
  const operationId = requireOperationId(input);
  const id = `web_${type === 'fact' ? 'fact' : type === 'convention' ? 'conv' : isArtifactType(type) ? 'art' : type}_${createHash('sha256')
      .update(JSON.stringify([effectiveTenantId, userId, operationId]))
      .digest('hex').slice(0, 24)}`;
  if (scopeType === 'org' && scopeId !== effectiveTenantId) {
    throw new BadRequestException({ code: 'INVALID_SCOPE', message: 'Organization scope ID must match the tenant' });
  }
  await assertCanWriteScope(prisma.client, effectiveTenantId, scopeType, scopeId, userId);

  if (isArtifactType(type)) {
    const content = input.content ?? '';
    if (input.folderId) {
      const folder = await prisma.client.knowledgeFolder.findFirst({
        where: { id: input.folderId, tenantId: effectiveTenantId, scopeType, scopeId },
        select: { id: true },
      });
      if (!folder) throw new BadRequestException('Folder not found in this scope');
    }
    const mimeType = type === 'skill' ? 'text/markdown' : 'text/plain';
    const contentHash = createHash('sha256').update(content).digest('hex');
    const storageKey = `${effectiveTenantId}/artifacts/${id}/revisions/${randomUUID()}`;
    const logger = new Logger('createKnowledgeItem');
    try {
      await queueArtifactStorageCleanup(effectiveTenantId, storageKey);
      await putObject(storageKey, content, mimeType);
      await commitArtifactCreate(await prepareArtifactCreate({
        tenantId: effectiveTenantId, artifactId: id, name: input.title,
        description: content.slice(0, 200) || null,
        artifactType: type as 'skill' | 'doc' | 'data' | 'template' | 'persona',
        mimeType, storageKey, contentHash, sizeBytes: Buffer.byteLength(content, 'utf-8'),
        visibility: scopeType === 'org' ? 'org' : 'private',
        scope: { scopeType: scopeType as 'individual' | 'org', scopeId },
        parsedMeta: type === 'skill' ? parseSkillFrontmatter(content) : {},
        storedBy: userId, folderId: input.folderId ?? null, path: input.path ?? null,
        shouldIndex: true, operationKey: `web:artifact:create:${operationId}`,
        principal: { kind: 'user', userId },
      }));
    } catch (error) {
      await releaseArtifactStorageCleanup(effectiveTenantId, storageKey).catch((cleanupError: unknown) => {
        logger.warn(`Could not release artifact cleanup ${storageKey}: ${(cleanupError as Error).message}`);
      });
      await dispatchArtifactOutbox({ tenantId: effectiveTenantId,
        enqueueIndex, deleteObject }).catch((cleanupError: unknown) => {
        logger.warn(`Could not dispatch artifact cleanup ${storageKey}: ${(cleanupError as Error).message}`);
      });
      rethrowContinuityError(error);
    }
    await dispatchArtifactOutbox({ tenantId: effectiveTenantId,
      enqueueIndex, deleteObject }).catch((error: unknown) => {
      logger.warn(`Could not dispatch artifact jobs for ${id}: ${(error as Error).message}`);
    });
    return getKnowledgeItem(prisma, id, type, effectiveTenantId);
  }

  switch (type) {
    case 'fact': {
      const valueJson = input.metadata ?? {};
      try {
        await upsertFactForPrincipal({ id, tenantId: effectiveTenantId, key: input.title,
          valueJson, storedBy: userId, operationId,
          scope: { scopeType: scopeType as 'individual' | 'org', scopeId } }, { kind: 'user', userId });
      } catch (error) {
        rethrowContinuityError(error);
      }
      return getKnowledgeItem(prisma, id, 'fact', effectiveTenantId);
    }
    case 'convention':
      try {
        const priorEdit = await prisma.client.continuityOperation.findUnique({ where: {
          tenantId_operationKey: { tenantId: effectiveTenantId,
            operationKey: `web:convention:update:${operationId}` },
        } });
        if (priorEdit) {
          const result = readCommitReceipt(priorEdit.resultJson);
          const history = await prisma.client.conventionRevision.findUnique({ where: {
            tenantId_conventionId_captureSeq: { tenantId: effectiveTenantId,
              conventionId: priorEdit.targetId, captureSeq: result.revision },
          } });
          if (priorEdit.action !== 'convention.update' || priorEdit.targetType !== 'convention'
            || priorEdit.principalType !== 'user' || priorEdit.principalId !== userId
            || !history || history.key !== input.title || history.value !== (input.content ?? '')
            || history.scopeType !== scopeType || history.scopeId !== scopeId) {
            throw new ContinuityWriteError('IDEMPOTENCY_CONFLICT',
              'The operation ID belongs to another convention write');
          }
          return { id: priorEdit.targetId, type: 'convention', title: history.key,
            summary: history.value, scope: { type: history.scopeType, id: history.scopeId },
            tenantOrigin: classifyTenantOrigin(effectiveTenantId, personalTenantId),
            createdAt: history.updatedAt.toISOString(), updatedAt: history.updatedAt.toISOString(),
            metadata: { source: history.source, value: history.value } };
        }
        await commitConventionWrite(await prepareConventionWrite({
          kind: 'convention.create', tenantId: effectiveTenantId, conventionId: id,
          scope: { scopeType: scopeType as 'individual' | 'org', scopeId },
          key: input.title, value: input.content ?? '',
          operationKey: `web:convention:create:${operationId}`,
          principal: { kind: 'user', userId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
      return getKnowledgeItem(prisma, id, 'convention', effectiveTenantId);
    default:
      throw new BadRequestException(`Cannot create knowledge items of type: ${input.type} via web UI`);
  }
}

async function webFactRevisionItem(prisma: PrismaService, tenantId: string, id: string,
  revision: number, personalTenantId: string | undefined,
  requesterId: string): Promise<KnowledgeItemDto> {
  const membership = await prisma.client.userTenantMembership.findUnique({
    where: { userId_tenantId: { userId: requesterId, tenantId } },
    select: { role: true, user: { select: { status: true } } },
  });
  if (!membership || membership.user.status !== 'active') {
    rethrowContinuityError(new ContinuityWriteError('UNAUTHORIZED_SCOPE',
      'The user has no active membership'));
  }
  const history = await prisma.client.factRevision.findFirst({ where: {
    tenantId, factId: id, factRevision: revision,
  }, orderBy: { captureSeq: 'desc' } });
  if (!history) throw new NotFoundException('Fact history not found');
  assertScopeAccess(history, requesterId);
  await assertCanWriteScope(prisma.client, tenantId,
    history.scopeType, history.scopeId, requesterId);
  const current = await prisma.client.fact.findUnique({ where: {
    tenantId_id: { tenantId, id },
  }, select: { createdAt: true } });
  return { id, type: 'fact', title: history.key,
    summary: JSON.stringify(history.valueJson ?? ''),
    scope: { type: history.scopeType, id: history.scopeId },
    tenantOrigin: classifyTenantOrigin(tenantId, personalTenantId),
    createdAt: (current?.createdAt ?? history.capturedAt).toISOString(),
    updatedAt: history.capturedAt.toISOString(),
    metadata: { valueJson: history.valueJson,
      confidence: history.confidence?.toNumber() ?? null,
      category: history.category, revision },
  };
}

export async function updateKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, input: UpdateKnowledgeItemDto, contentCache?: ContentCacheService, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
  const type = normalizeType(rawType);
  const operationId = requireOperationId(input);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const existing = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!existing) throw new NotFoundException('Artifact not found');
    await assertCanMutateItem(prisma, existing, requesterId);
    const ownerTenantId = existing.tenantId;
    if (!requesterId) throw new ForbiddenException('A user is required to edit an artifact');
    const content = input.content;
    const storageKey = content === undefined ? undefined
      : `${ownerTenantId}/artifacts/${id}/revisions/${randomUUID()}`;
    const mimeType = content === undefined ? undefined
      : existing.artifactType === 'skill' ? 'text/markdown' : 'text/plain';
    const logger = new Logger('updateKnowledgeItem');
    try {
      if (storageKey && content !== undefined && mimeType) {
        await queueArtifactStorageCleanup(ownerTenantId, storageKey);
        await putObject(storageKey, content, mimeType);
      }
      await commitArtifactUpdate(await prepareArtifactUpdate({
        tenantId: ownerTenantId, artifactId: id,
        expectedUpdatedAt: existing.updatedAt.toISOString(),
        expectedStorageKey: existing.storageKey,
        name: input.title, description: content === undefined ? undefined : content.slice(0, 200),
        storageKey,
        contentHash: content === undefined ? undefined
          : createHash('sha256').update(content).digest('hex'),
        mimeType, sizeBytes: content === undefined ? undefined : Buffer.byteLength(content, 'utf-8'),
        parsedMeta: content !== undefined && existing.artifactType === 'skill'
          ? parseSkillFrontmatter(content) : undefined,
        operationKey: `web:artifact:update:${operationId}`,
        principal: { kind: 'user', userId: requesterId },
      }));
    } catch (error) {
      if (storageKey) {
        await releaseArtifactStorageCleanup(ownerTenantId, storageKey).catch((cleanupError: unknown) => {
          logger.warn(`Could not release artifact cleanup ${storageKey}: ${(cleanupError as Error).message}`);
        });
        await dispatchArtifactOutbox({ tenantId: ownerTenantId,
          enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((cleanupError: unknown) => {
          logger.warn(`Could not dispatch artifact cleanup ${storageKey}: ${(cleanupError as Error).message}`);
        });
      }
      rethrowContinuityError(error);
    }
    if (storageKey && contentCache) {
      await contentCache.invalidate(existing.storageKey).catch((error: unknown) => {
        logger.warn(`Could not invalidate cached artifact ${id}: ${(error as Error).message}`);
      });
    }
    await dispatchArtifactOutbox({ tenantId: ownerTenantId,
      enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
      logger.warn(`Could not dispatch artifact jobs for ${id}: ${(error as Error).message}`);
    });

    return getKnowledgeItem(prisma, id, type, tenantId, contentCache, personalTenantId, requesterId);
  }

  switch (type) {
    case 'fact': {
      const operationKey = `web:fact:update:${operationId}`;
      const receiptIntent = { id, type: 'fact', title: input.title,
        content: input.content, metadata: input.metadata,
        expectedRevision: input.expectedRevision, operationId };
      const receipt = await prisma.client.continuityOperation.findFirst({ where: {
        tenantId: { in: tenantIds }, operationKey,
      } });
      if (receipt) {
        if (!requesterId) throw new ForbiddenException('A user is required to edit a fact');
        if (input.expectedRevision === undefined) {
          throw new BadRequestException({ code: 'EXPECTED_REVISION_REQUIRED',
            message: 'A fact revision is required' });
        }
        if (receipt.principalType !== 'user' || receipt.principalId !== requesterId
          || receipt.action !== 'fact.update' || receipt.targetType !== 'fact'
          || receipt.targetId !== id) {
          throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT',
            message: 'The operation key belongs to another write' });
        }
        const membership = await prisma.client.userTenantMembership.findUnique({
          where: { userId_tenantId: { userId: requesterId, tenantId: receipt.tenantId } },
          select: { user: { select: { status: true } } },
        });
        if (!membership || membership.user.status !== 'active') {
          rethrowContinuityError(new ContinuityWriteError('UNAUTHORIZED_SCOPE',
            'The user has no active membership'));
        }
        let result;
        try {
          result = replayCommitReceipt(receipt, hash(receiptIntent),
            'The operation key belongs to another payload');
        } catch (error) {
          rethrowContinuityError(error);
        }
        return webFactRevisionItem(prisma, receipt.tenantId, id, result.revision,
          personalTenantId, requesterId);
      }
      const existing = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!existing) throw new NotFoundException('Fact not found');
      await assertCanMutateItem(prisma, existing, requesterId);
      if (input.expectedRevision === undefined) {
        throw new BadRequestException({ code: 'EXPECTED_REVISION_REQUIRED',
          message: 'A fact revision is required' });
      }
      if (!requesterId) throw new ForbiddenException('A user is required to edit a fact');
      const fact: FactInput = {
        id, tenantId: existing.tenantId, key: input.title ?? existing.key,
        valueJson: (input.metadata ?? (input.content !== undefined
          ? { value: input.content } : existing.valueJson)) as Record<string, unknown>,
        confidence: existing.confidence?.toNumber() ?? undefined,
        sourceRef: existing.sourceRef ?? undefined, category: existing.category ?? undefined,
        memoryTier: (existing.memoryTier ?? 'user') as FactInput['memoryTier'],
        validFrom: existing.validFrom?.toISOString(), validUntil: existing.validUntil?.toISOString(),
        sessionRef: existing.sessionRef ?? undefined, agentId: existing.agentId ?? undefined,
        scope: { scopeType: existing.scopeType as 'individual' | 'org', scopeId: existing.scopeId,
          projectId: existing.projectId ?? undefined },
      };
      let result;
      try {
        const prepared = await prepare({ kind: 'fact.update', operationKey,
          principal: { kind: 'user', userId: requesterId }, fact,
          expectedRevision: input.expectedRevision, receiptIntent });
        result = await commit(prepared);
      } catch (error) {
        rethrowContinuityError(error);
      }
      return webFactRevisionItem(prisma, existing.tenantId, id, result.revision,
        personalTenantId, requesterId);
    }
    case 'convention': {
      const existing = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!requesterId) throw new ForbiddenException('A user is required to edit a convention');
      const receipt = existing ? null : await prisma.client.continuityOperation.findFirst({ where: {
        tenantId: { in: tenantIds }, operationKey: `web:convention:update:${operationId}`,
      }, select: { tenantId: true } });
      if (!existing && !receipt) throw new NotFoundException('Convention not found');
      if (existing) await assertCanMutateItem(prisma, existing, requesterId);
      let result: Awaited<ReturnType<typeof commitConventionWrite>>;
      try {
        result = await commitConventionWrite(await prepareConventionWrite({
          kind: 'convention.update', tenantId: (existing ?? receipt)!.tenantId, conventionId: id,
          ...(input.title !== undefined ? { key: input.title } : {}),
          ...(input.content !== undefined ? { value: input.content } : {}),
          operationKey: `web:convention:update:${operationId}`,
          principal: { kind: 'user', userId: requesterId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
      if (!existing && result.alreadyApplied) {
        const history = await prisma.client.conventionRevision.findUnique({ where: {
          tenantId_conventionId_captureSeq: { tenantId: receipt!.tenantId,
            conventionId: id, captureSeq: result.revision },
        } });
        if (!history) throw new NotFoundException('Convention history not found');
        assertScopeAccess(history, requesterId);
        return { id, type: 'convention', title: history.key, summary: history.value,
          scope: { type: history.scopeType, id: history.scopeId },
          tenantOrigin: classifyTenantOrigin(receipt!.tenantId, personalTenantId),
          createdAt: history.updatedAt.toISOString(), updatedAt: history.updatedAt.toISOString(),
          metadata: { source: history.source, value: history.value } };
      }
      return getKnowledgeItem(prisma, id, 'convention', tenantId, undefined, personalTenantId, requesterId);
    }
    default:
      throw new BadRequestException(`Cannot update knowledge items of type: ${type} via web UI`);
  }
}

export async function updateKnowledgeTaskStatus(
  prisma: PrismaService,
  id: string,
  tenantId: string,
  input: KnowledgeTaskStatusUpdate,
  personalTenantId?: string,
  requesterId?: string,
): Promise<KnowledgeItemDto> {
  if (!requesterId) throw new ForbiddenException('A signed-in actor is required to update a task');
  const existing = await prisma.client.task.findFirst({
    where: { id, tenantId: { in: resolveTenantIds(tenantId, personalTenantId) } },
  });
  if (!existing) throw new NotFoundException('Task not found');
  await assertCanMutateItem(prisma, existing, requesterId);
  if (existing.scopeType !== 'individual' && existing.scopeType !== 'org') {
    throw new BadRequestException('Unsupported task scope');
  }

  try {
    await commitRecord(await prepareTaskStatusUpdate({ tenantId: existing.tenantId,
      taskId: id, status: input.status, expectedRevision: input.expectedRevision,
      operationId: input.operationId, principal: { kind: 'user', userId: requesterId } }));
  } catch (error) {
    rethrowContinuityError(error);
  }
  return getKnowledgeItem(prisma, id, 'task', tenantId, undefined, personalTenantId, requesterId);
}

type KnowledgeRevisionCommand = { expectedRevision?: number; operationId: string;
  sourceTenantId?: string };

function requireRevisionCommand(input?: KnowledgeRevisionCommand): KnowledgeRevisionCommand & { expectedRevision: number } {
  if (!input || typeof input.expectedRevision !== 'number'
    || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0
    || typeof input.operationId !== 'string' || !input.operationId) {
    throw new BadRequestException('An expectedRevision and operationId are required');
  }
  return { ...input, expectedRevision: input.expectedRevision };
}

function requireOperationId(input?: KnowledgeRevisionCommand): string {
  if (!input || typeof input.operationId !== 'string' || !input.operationId) {
    throw new BadRequestException('An operationId is required');
  }
  return input.operationId;
}

async function replayWebLifecycleReceipt(
  prisma: PrismaService, type: string, action: 'archive' | 'restore', id: string,
  tenantIds: string[], requesterId?: string, command?: KnowledgeRevisionCommand,
): Promise<boolean> {
  if (!requesterId || !command?.operationId) return false;
  const kind = isArtifactType(type) ? 'artifact' : type;
  const operationKey = `web:${kind}:${action}:${command.operationId}`;
  const receipt = await prisma.client.continuityOperation.findFirst({ where: {
    tenantId: { in: tenantIds }, operationKey,
    principalType: 'user', principalId: requesterId,
  } });
  if (!receipt) return false;
  const membership = await prisma.client.userTenantMembership.findUnique({
    where: { userId_tenantId: { userId: requesterId, tenantId: receipt.tenantId } },
    select: { role: true, user: { select: { status: true } } },
  });
  if (!membership || membership.user.status !== 'active') {
    rethrowContinuityError(new ContinuityWriteError('UNAUTHORIZED_SCOPE',
      'The user has no active membership'));
  }
  if (receipt.action !== `${kind}.${action}` || receipt.targetType !== kind
    || receipt.targetId !== id) {
    throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT',
      message: 'The operation key belongs to another write' });
  }
  const eventWhere = { tenantId: receipt.tenantId, resourceType: kind,
    resourceId: id, createdAt: { lte: receipt.createdAt } };
  const operationEvent = await prisma.client.eventLog.findFirst({ where: {
    ...eventWhere, operationKey,
  }, select: { scopeType: true, scopeId: true } });
  const current = operationEvent ? null : kind === 'artifact'
    ? await prisma.client.artifact.findUnique({ where: { tenantId_id: {
      tenantId: receipt.tenantId, id,
    } }, select: { scopeType: true, scopeId: true } })
    : kind === 'fact'
      ? await prisma.client.fact.findUnique({ where: { tenantId_id: {
        tenantId: receipt.tenantId, id,
      } }, select: { scopeType: true, scopeId: true } })
      : kind === 'decision'
        ? await prisma.client.decision.findUnique({ where: { tenantId_id: {
          tenantId: receipt.tenantId, id,
        } }, select: { scopeType: true, scopeId: true } })
        : kind === 'task'
          ? await prisma.client.task.findUnique({ where: { tenantId_id: {
            tenantId: receipt.tenantId, id,
          } }, select: { scopeType: true, scopeId: true } })
          : kind === 'convention'
            ? await prisma.client.convention.findFirst({ where: { id, tenantId: receipt.tenantId },
              select: { scopeType: true, scopeId: true } }) : null;
  const priorEvent = operationEvent || current ? null : await prisma.client.eventLog.findFirst({
    where: eventWhere, orderBy: { createdAt: 'desc' },
    select: { scopeType: true, scopeId: true },
  });
  const history = operationEvent || current || priorEvent ? null : kind === 'fact'
    ? await prisma.client.factRevision.findFirst({ where: {
      tenantId: receipt.tenantId, factId: id,
    }, orderBy: { captureSeq: 'desc' }, select: { scopeType: true, scopeId: true } })
    : kind === 'decision'
      ? await prisma.client.decisionRevision.findFirst({ where: {
        tenantId: receipt.tenantId, decisionId: id,
      }, orderBy: { revision: 'desc' }, select: { scopeType: true, scopeId: true } })
      : kind === 'task'
        ? await prisma.client.taskRevision.findFirst({ where: {
          tenantId: receipt.tenantId, taskId: id,
        }, orderBy: { captureSeq: 'desc' }, select: { scopeType: true, scopeId: true } })
        : kind === 'convention'
          ? await prisma.client.conventionRevision.findFirst({ where: {
            tenantId: receipt.tenantId, conventionId: id,
          }, orderBy: { captureSeq: 'desc' }, select: { scopeType: true, scopeId: true } }) : null;
  const scope = operationEvent ?? current ?? priorEvent ?? history;
  if (!scope) {
    rethrowContinuityError(new ContinuityWriteError('UNAUTHORIZED_SCOPE',
      'The operation scope is unavailable'));
  }
  if (scope.scopeType === 'individual' && scope.scopeId !== requesterId) {
    throw new NotFoundException('Knowledge item not found');
  }
  if (scope.scopeType === 'org' && membership.role !== 'owner' && membership.role !== 'admin') {
    throw new ForbiddenException('Only owners and admins can change organization knowledge');
  }
  const principal = { kind: 'user' as const, userId: requesterId };
  const operation = kind === 'artifact'
    ? { kind: `artifact.${action}`, tenantId: receipt.tenantId, artifactId: id, operationKey }
    : kind === 'convention'
      ? { kind: `convention.${action}`, tenantId: receipt.tenantId, conventionId: id,
        operationKey, principal }
      : kind === 'fact'
        ? { kind: `fact.${action}`, tenantId: receipt.tenantId, factId: id,
          expectedRevision: requireRevisionCommand(command).expectedRevision,
          operationKey, principal }
        : { kind: `${kind}.${action}`, tenantId: receipt.tenantId, recordId: id,
          expectedRevision: requireRevisionCommand(command).expectedRevision,
          operationKey, principal };
  const payloadHash = kind === 'artifact'
    ? hash([operation, 'user', requesterId]) : hash(operation);
  try {
    replayCommitReceipt(receipt, payloadHash, 'The operation key belongs to another write');
  } catch (error) {
    rethrowContinuityError(error);
  }
  return true;
}

async function writeWebRecordLifecycle(
  kind: 'decision.archive' | 'decision.restore' | 'task.archive' | 'task.restore',
  tenantId: string, recordId: string, requesterId?: string, command?: KnowledgeRevisionCommand
): Promise<void> {
  const input = requireRevisionCommand(command);
  if (!requesterId) throw new ForbiddenException('A user is required to change a record');
  try {
    await commitRecordLifecycle(await prepareRecordLifecycle({ kind, tenantId, recordId,
      expectedRevision: input.expectedRevision,
      operationKey: `web:${kind.replace('.', ':')}:${input.operationId}`,
      principal: { kind: 'user', userId: requesterId } }));
  } catch (error) {
    rethrowContinuityError(error);
  }
}

export async function archiveKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string, command?: KnowledgeRevisionCommand): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  if (await replayWebLifecycleReceipt(prisma, type, 'archive', id,
    tenantIds, requesterId, command)) return { ok: true };

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, a, requesterId);
    if (a) {
      const operationId = requireOperationId(command);
      if (!requesterId) throw new ForbiddenException('A user is required to archive an artifact');
      try {
        await commitArtifactLifecycle(await prepareArtifactLifecycle({
          kind: 'artifact.archive', tenantId: a.tenantId, artifactId: id,
          operationKey: `web:artifact:archive:${operationId}`,
          principal: { kind: 'user', userId: requesterId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, f, requesterId);
    if (f) {
      const input = requireRevisionCommand(command);
      if (!requesterId) throw new ForbiddenException('A user is required to archive a fact');
      try {
        await commit(await prepare({ kind: 'fact.archive',
          operationKey: `web:fact:archive:${input.operationId}`,
          principal: { kind: 'user', userId: requesterId },
          tenantId: f.tenantId, factId: id, expectedRevision: input.expectedRevision }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, c, requesterId);
    if (c) {
      const operationId = requireOperationId(command);
      if (!requesterId) throw new ForbiddenException('A user is required to archive a convention');
      try {
        await commitConventionLifecycle(await prepareConventionLifecycle({
          kind: 'convention.archive', operationKey: `web:convention:archive:${operationId}`,
          tenantId: c.tenantId, conventionId: id, principal: { kind: 'user', userId: requesterId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'decision') {
    const d = await prisma.client.decision.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, d, requesterId);
    if (d) await writeWebRecordLifecycle('decision.archive', d.tenantId, id, requesterId, command);
  } else if (type === 'task') {
    const t = await prisma.client.task.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, t, requesterId);
    if (t) await writeWebRecordLifecycle('task.archive', t.tenantId, id, requesterId, command);
  } else if (type === 'folder') {
    const folder = await prisma.client.knowledgeFolder.findFirst({ where: {
      id, tenantId: { in: tenantIds },
    } });
    await assertLifecycleItem(prisma, folder, requesterId);
    throw new BadRequestException('Folders cannot be archived');
  }
  return { ok: true };
}

const deleteLogger = new Logger('knowledge-mutations.delete');

export async function deleteKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string, command?: KnowledgeRevisionCommand): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const rows = await prisma.client.artifact.findMany({ where: {
      id, tenantId: { in: tenantIds }, artifactType: type,
    } });
    const operationKey = command?.operationId
      ? `web:artifact:delete:${command.operationId}` : null;
    const receipts = operationKey ? await prisma.client.continuityOperation.findMany({ where: {
      tenantId: { in: tenantIds }, operationKey,
      principalType: 'user', principalId: requesterId,
    }, select: { tenantId: true, action: true, targetId: true } }) : [];
    for (const row of rows) {
      if (receipts.some((receipt) => receipt.tenantId === row.tenantId
        && receipt.action === 'artifact.delete' && receipt.targetId === id)) continue;
      await assertCanMutateItem(prisma, row, requesterId);
    }
    const targets = [...new Set([...rows.map((row) => row.tenantId),
      ...receipts.map((receipt) => receipt.tenantId)])].sort();
    if (targets.length === 0) throw new NotFoundException('Knowledge item not found');
    const operationId = requireOperationId(command);
    if (!requesterId) throw new ForbiddenException('A user is required to delete an artifact');
    try {
      const prepared = await Promise.all(targets.map((targetTenantId) => prepareArtifactDelete({
        tenantId: targetTenantId, artifactId: id,
        operationKey: `web:artifact:delete:${operationId}`,
        principal: { kind: 'user', userId: requesterId },
      })));
      await prisma.client.$transaction(async (tx) => {
        for (const item of prepared) await commitArtifactDelete(item, tx);
      }, { timeout: 30_000, maxWait: 10_000 });
    } catch (error) {
      rethrowContinuityError(error);
    }
    for (const targetTenantId of targets) {
      await dispatchArtifactOutbox({ tenantId: targetTenantId,
        enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
        deleteLogger.warn(`Could not dispatch artifact cleanup for ${id}: ${(error as Error).message}`);
      });
    }
    return { ok: true };
  }

  switch (type) {
    case 'fact': {
      const rows = await prisma.client.fact.findMany({ where: { id, tenantId: { in: tenantIds } } });
      for (const row of rows) await assertCanMutateItem(prisma, row, requesterId);
      if (!requesterId) throw new ForbiddenException('A user is required to delete a fact');
      if (rows.length === 0 && !command) throw new NotFoundException('Knowledge item not found');
      const input = requireRevisionCommand(command);
      const operationKey = `web:fact:delete:${input.operationId}`;
      const receipts = await prisma.client.continuityOperation.findMany({ where: {
        tenantId: { in: tenantIds }, operationKey,
        principalType: 'user', principalId: requesterId,
      }, select: { tenantId: true } });
      const targets = [...new Set([
        ...rows.map((row) => row.tenantId), ...receipts.map((receipt) => receipt.tenantId),
      ])].sort();
      if (targets.length === 0) throw new NotFoundException('Knowledge item not found');
      try {
        const prepared = await Promise.all(targets.map((targetTenantId) => prepare({
          kind: 'fact.delete', tenantId: targetTenantId, factId: id,
          expectedRevision: input.expectedRevision, operationKey,
          principal: { kind: 'user', userId: requesterId },
        })));
        await prisma.client.$transaction(async (tx) => {
          for (const item of prepared) {
            if (!item.observedScope) throw new ConflictException('The deleted fact scope is unavailable');
            await authorizeWriteScope(tx, item.operation.principal, item.tenantId,
              item.observedScope);
          }
          for (const item of prepared) await commit(item, { tx });
        }, { timeout: 30_000, maxWait: 10_000 });
      } catch (error) {
        rethrowContinuityError(error);
      }
      return { ok: true };
    }
    case 'decision':
    case 'task':
      await deleteWebRecord(prisma, type, id, tenantIds, requesterId, command);
      return { ok: true };
    case 'convention':
      await deleteWebRecord(prisma, type, id, tenantIds, requesterId, command);
      return { ok: true };
    case 'folder': {
      const row = await prisma.client.knowledgeFolder.findFirst({ where: {
        id, tenantId: { in: tenantIds },
      } });
      await assertLifecycleItem(prisma, row, requesterId);
      throw new BadRequestException('Delete folders through the folder route');
    }
    default:
      throw new BadRequestException(`Cannot delete knowledge items of type: ${type}`);
  }
}

async function deleteWebRecord(
  prisma: PrismaService, type: 'decision' | 'task' | 'convention', id: string,
  tenantIds: string[], requesterId?: string, command?: KnowledgeRevisionCommand
): Promise<number> {
  if (!requesterId) throw new ForbiddenException('A user is required to delete a record');
  const rows = type === 'decision'
    ? await prisma.client.decision.findMany({ where: { id, tenantId: { in: tenantIds } } })
    : type === 'task'
      ? await prisma.client.task.findMany({ where: { id, tenantId: { in: tenantIds } } })
      : await prisma.client.convention.findMany({ where: { id, tenantId: { in: tenantIds } } });
  for (const row of rows) await assertCanMutateItem(prisma, row, requesterId);
  if (rows.length === 0 && !command) throw new NotFoundException('Knowledge item not found');
  const operationId = type === 'convention'
    ? requireOperationId(command) : requireRevisionCommand(command).operationId;
  const expectedRevision = type === 'convention' ? undefined : command!.expectedRevision;
  const operationKey = `web:${type}:delete:${operationId}`;
  const receipts = await prisma.client.continuityOperation.findMany({ where: {
    tenantId: { in: tenantIds }, operationKey,
    principalType: 'user', principalId: requesterId,
  }, select: { tenantId: true } });
  const targets = [...new Set([
    ...rows.map((row) => row.tenantId), ...receipts.map((receipt) => receipt.tenantId),
  ])].sort();
  if (targets.length === 0) throw new NotFoundException('Knowledge item not found');
  try {
    const prepared = await Promise.all(targets.map((targetTenantId) => prepareRecordDelete({
      kind: type, tenantId: targetTenantId, recordId: id, operationKey,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      principal: { kind: 'user', userId: requesterId },
    })));
    return await prisma.client.$transaction(async (tx) => {
      for (const item of prepared) {
        await authorizeWriteScope(tx, item.operation.principal, item.operation.tenantId,
          item.scope);
      }
      let deleted = 0;
      for (const item of prepared) {
        const result = await commitRecordDelete(item, tx);
        if (result.changed && !result.alreadyApplied) deleted += 1;
      }
      return deleted;
    }, { timeout: 30_000, maxWait: 10_000 });
  } catch (error) {
    rethrowContinuityError(error);
  }
}

export async function bulkDeleteKnowledgeItems(
  prisma: PrismaService,
  items: Array<{ id: string; type: string; expectedRevision?: number; tenantId?: string }>,
  tenantId: string,
  personalTenantId?: string,
  requesterId?: string,
  command?: { operationId: string },
): Promise<{ ok: true; deleted: number }> {
  if (items.length > 500) {
    throw new BadRequestException('Cannot delete more than 500 items in one request');
  }
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  const ownScope = ownDeleteScope(requesterId);
  let deleted = 0;

  for (const item of items) {
    const type = normalizeType(item.type);
    if (!isArtifactType(type) && !['folder', 'fact', 'decision', 'task', 'convention'].includes(type)) {
      throw new BadRequestException({ code: 'INVALID_OPERATION', message: 'Unknown knowledge item type' });
    }
  }

  if (requesterId) {
    for (const item of items) {
      const where = { id: item.id, tenantId: item.tenantId ?? { in: tenantIds }, ...ownScope };
      const type = normalizeType(item.type);
      const rows = isArtifactType(type)
        ? await prisma.client.artifact.findMany({ where, select: { tenantId: true, scopeType: true, scopeId: true } })
        : type === 'folder'
          ? await prisma.client.knowledgeFolder.findMany({ where,
            select: { tenantId: true, scopeType: true, scopeId: true } })
        : type === 'fact'
          ? await prisma.client.fact.findMany({ where, select: { tenantId: true, scopeType: true, scopeId: true } })
          : type === 'decision'
            ? await prisma.client.decision.findMany({ where, select: { tenantId: true, scopeType: true, scopeId: true } })
            : type === 'task'
              ? await prisma.client.task.findMany({ where, select: { tenantId: true, scopeType: true, scopeId: true } })
              : type === 'convention'
                ? await prisma.client.convention.findMany({ where, select: { tenantId: true, scopeType: true, scopeId: true } })
                : [];
      for (const row of rows) {
        if (type === 'folder') assertScopeAccess(row, requesterId);
        else await assertCanMutateItem(prisma, row, requesterId);
      }
    }
  }

  const bulkItems = items.flatMap((item): BulkDeleteItem[] => {
    const kind = normalizeType(item.type);
    const owner = item.tenantId ? { tenantId: item.tenantId } : {};
    return kind === 'fact' || kind === 'decision' || kind === 'task' || kind === 'convention'
      ? [{ kind, id: item.id, expectedRevision: item.expectedRevision, ...owner }]
      : isArtifactType(kind) ? [{ kind: 'artifact', id: item.id, artifactType: kind, ...owner }]
        : kind === 'folder' ? [{ kind: 'folder', id: item.id, ...owner }] : [];
  });
  if (bulkItems.length > 0) {
    if (!requesterId) throw new ForbiddenException('A user is required to delete knowledge items');
    const operationId = requireOperationId(command);
    try {
      const prepared = await prepareBulkDelete({
        operationKey: `web:bulk-delete:${operationId}`,
        principal: { kind: 'user', userId: requesterId }, tenantIds, items: bulkItems,
      });
      deleted += (await commitBulkDelete(prepared)).deleted;
    } catch (error) {
      rethrowContinuityError(error);
    }
    if (bulkItems.some((item) => item.kind === 'artifact' || item.kind === 'folder')) {
      for (const targetTenantId of tenantIds) {
        await dispatchArtifactOutbox({ tenantId: targetTenantId,
          enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
          deleteLogger.warn(`Could not dispatch bulk artifact cleanup: ${(error as Error).message}`);
        });
      }
    }
  }

  return { ok: true, deleted };
}

function ownDeleteScope(requesterId?: string) {
  return requesterId ? { OR: [{ scopeType: { not: 'individual' } }, { scopeId: requesterId }] } : {};
}

export async function restoreKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string, command?: KnowledgeRevisionCommand): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  if (await replayWebLifecycleReceipt(prisma, type, 'restore', id,
    tenantIds, requesterId, command)) return { ok: true };

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, a, requesterId);
    if (a) {
      const operationId = requireOperationId(command);
      if (!requesterId) throw new ForbiddenException('A user is required to restore an artifact');
      try {
        await commitArtifactLifecycle(await prepareArtifactLifecycle({
          kind: 'artifact.restore', tenantId: a.tenantId, artifactId: id,
          operationKey: `web:artifact:restore:${operationId}`,
          principal: { kind: 'user', userId: requesterId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, f, requesterId);
    if (f) {
      const input = requireRevisionCommand(command);
      if (!requesterId) throw new ForbiddenException('A user is required to restore a fact');
      try {
        await commit(await prepare({ kind: 'fact.restore',
          operationKey: `web:fact:restore:${input.operationId}`,
          principal: { kind: 'user', userId: requesterId },
          tenantId: f.tenantId, factId: id, expectedRevision: input.expectedRevision }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, c, requesterId);
    if (c) {
      const operationId = requireOperationId(command);
      if (!requesterId) throw new ForbiddenException('A user is required to restore a convention');
      try {
        await commitConventionLifecycle(await prepareConventionLifecycle({
          kind: 'convention.restore', operationKey: `web:convention:restore:${operationId}`,
          tenantId: c.tenantId, conventionId: id, principal: { kind: 'user', userId: requesterId },
        }));
      } catch (error) {
        rethrowContinuityError(error);
      }
    }
  } else if (type === 'decision') {
    const d = await prisma.client.decision.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, d, requesterId);
    if (d) await writeWebRecordLifecycle('decision.restore', d.tenantId, id, requesterId, command);
  } else if (type === 'task') {
    const t = await prisma.client.task.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    await assertLifecycleItem(prisma, t, requesterId);
    if (t) await writeWebRecordLifecycle('task.restore', t.tenantId, id, requesterId, command);
  } else if (type === 'folder') {
    const folder = await prisma.client.knowledgeFolder.findFirst({ where: {
      id, tenantId: { in: tenantIds },
    } });
    await assertLifecycleItem(prisma, folder, requesterId);
    throw new BadRequestException('Folders cannot be restored');
  }
  return { ok: true };
}

export async function duplicateKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, userId: string, personalTenantId?: string, operationId?: string): Promise<KnowledgeItemDto> {
  operationId = requireOperationId({ operationId: operationId ?? '' });
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  let newId = type === 'fact' || type === 'convention'
    ? duplicateRecordId(type, tenantId, userId, operationId) : duplicateRecordId('artifact', tenantId, userId, operationId);

  if (isArtifactType(type)) {
    const stableOperationId = operationId;
    const operationKey = `web:artifact:duplicate:${stableOperationId}`;
    const receipt = await prisma.client.continuityOperation.findFirst({ where: {
      tenantId: { in: tenantIds }, operationKey, action: 'artifact.duplicate',
    }, select: { tenantId: true } });
    const rows = await prisma.client.artifact.findMany({ where: {
      id, tenantId: { in: tenantIds }, artifactType: type,
    } });
    if (!receipt && rows.length !== 1) {
      if (rows.length > 1) throw new ConflictException('The source tenant is ambiguous');
      throw new NotFoundException('Item not found');
    }
    const sourceTenantId = receipt?.tenantId ?? rows[0]!.tenantId;
    newId = duplicateRecordId('artifact', sourceTenantId, userId, stableOperationId);
    const principal = { kind: 'user' as const, userId };
    let prepared;
    try {
      prepared = await prepareArtifactDuplicate({ tenantId: sourceTenantId,
        sourceArtifactId: id, artifactId: newId,
        artifactType: type as 'skill' | 'doc' | 'data' | 'template' | 'persona',
        operationKey, principal });
      if (!prepared.source) {
        await commitArtifactDuplicate(prepared);
      } else {
        const source = prepared.source;
        await assertCanMutateItem(prisma, source, userId);
        const { body } = await getObjectBuffer(source.storageKey);
        const storageKey = `${sourceTenantId}/artifacts/${newId}/revisions/${randomUUID()}`;
        const parsedMeta = source.parsedMeta && typeof source.parsedMeta === 'object'
          && !Array.isArray(source.parsedMeta) ? { ...source.parsedMeta } : {};
        delete parsedMeta.pendingStorageDeletes;
        delete parsedMeta.continuityArchiveVisibility;
        const created = await prepareArtifactCreate({ tenantId: sourceTenantId,
          artifactId: newId, name: `${source.name} (copy)`, description: source.description,
          artifactType: type as 'skill' | 'doc' | 'data' | 'template' | 'persona',
          mimeType: source.mimeType, storageKey,
          contentHash: createHash('sha256').update(body).digest('hex'),
          sizeBytes: body.length,
          visibility: source.visibility === 'archived' ? 'private'
            : source.visibility as 'private' | 'project' | 'org',
          scope: { scopeType: source.scopeType as 'individual' | 'project' | 'org',
            scopeId: source.scopeId },
          parsedMeta, storedBy: userId, folderId: source.folderId,
          path: source.path, shouldIndex: true,
          operationKey: `${operationKey}:create`, principal });
        await queueArtifactStorageCleanup(sourceTenantId, storageKey);
        try {
          await putObject(storageKey, body, source.mimeType);
          const result = await commitArtifactDuplicate(prepared, created);
          if (result.alreadyApplied) await releaseArtifactStorageCleanup(sourceTenantId, storageKey);
        } catch (error) {
          await releaseArtifactStorageCleanup(sourceTenantId, storageKey);
          throw error;
        }
      }
    } catch (error) {
      rethrowContinuityError(error);
    }
    await dispatchArtifactOutbox({ tenantId: sourceTenantId,
      enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
      new Logger('duplicateKnowledgeItem').warn(`Could not dispatch artifact jobs for ${newId}: ${(error as Error).message}`);
    });
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    const snapshot = f ?? (operationId ? await prisma.client.fact.findFirst({
      where: { id: newId, tenantId: { in: tenantIds } },
    }) : null);
    if (!snapshot) throw new NotFoundException('Item not found');
    await assertCanMutateItem(prisma, snapshot, userId);
    try {
      const prepared = await prepare({ kind: 'fact.duplicate',
        operationKey: `web:fact:duplicate:${operationId}`,
        principal: { kind: 'user', userId },
        sourceFactId: id, sourceExpectedRevision: f?.revision ?? 0,
        fact: { id: newId, tenantId: snapshot.tenantId,
          key: f ? `${f.key} (copy)` : snapshot.key,
          valueJson: (snapshot.valueJson ?? {}) as Record<string, unknown>, storedBy: userId,
          scope: { scopeType: snapshot.scopeType as 'individual' | 'org', scopeId: snapshot.scopeId,
            projectId: snapshot.projectId ?? undefined } },
      });
      await commit(prepared);
    } catch (error) {
      rethrowContinuityError(error);
    }
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    const candidateIds = operationId ? tenantIds.map((candidateTenantId) =>
      duplicateRecordId('convention', candidateTenantId, userId, operationId)) : [newId];
    const snapshot = c ?? (operationId ? await prisma.client.convention.findFirst({
      where: { id: { in: candidateIds }, tenantId: { in: tenantIds } },
    }) : null);
    if (!snapshot) throw new NotFoundException('Item not found');
    if (operationId) {
      newId = c
        ? duplicateRecordId('convention', c.tenantId, userId, operationId) : snapshot.id;
    }
    await assertCanMutateItem(prisma, snapshot, userId);
    try {
      const prepared = await prepareConventionWrite({ kind: 'convention.duplicate',
        tenantId: snapshot.tenantId, conventionId: newId, sourceConventionId: id,
        operationKey: `web:convention:duplicate:${operationId}`,
        principal: { kind: 'user', userId } });
      await commitConventionWrite(prepared);
    } catch (error) {
      rethrowContinuityError(error);
    }
  } else {
    throw new BadRequestException(`Cannot duplicate knowledge items of type: ${type} via web UI`);
  }

  return getKnowledgeItem(prisma, newId, type, tenantId, undefined, personalTenantId);
}

export async function moveKnowledgeItem(prisma: PrismaService, id: string, rawType: string,
  tenantId: string, userId: string, targetScope: string, targetScopeId: string,
  personalTenantId?: string, command?: KnowledgeRevisionCommand): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  const targetTenantId = resolveWriteTenantId(tenantId, personalTenantId, targetScope);

  if (type === 'fact' || type === 'convention') {
    const rows = type === 'fact'
      ? await prisma.client.fact.findMany({ where: { id, tenantId: { in: tenantIds } } })
      : await prisma.client.convention.findMany({ where: { id, tenantId: { in: tenantIds } } });
    if (rows.length === 1) await assertCanMutateItem(prisma, rows[0], userId);
    await assertCanWriteScope(prisma.client, targetTenantId, targetScope, targetScopeId, userId);
    const operationId = type === 'fact'
      ? requireRevisionCommand(command).operationId : requireOperationId(command);
    const operationKey = `web:${type}:transfer:${operationId}`;
    const receipt = await prisma.client.continuityOperation.findFirst({ where: {
      tenantId: { in: tenantIds }, operationKey,
    } });
    const receiptValue = receipt?.resultJson as { fromTenantId?: string } | undefined;
    if (receiptValue?.fromTenantId && command?.sourceTenantId
      && receiptValue.fromTenantId !== command.sourceTenantId) {
      throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT',
        message: 'The operation key belongs to another source tenant' });
    }
    const sourceTenantId = receiptValue?.fromTenantId ?? command?.sourceTenantId
      ?? (rows.length === 1 ? rows[0]!.tenantId : null);
    if (!sourceTenantId || !tenantIds.includes(sourceTenantId)) {
      if (rows.length > 1) throw new ConflictException('The source tenant is ambiguous');
      throw new NotFoundException('Item not found');
    }
    const row = rows.find((candidate) => candidate.tenantId === sourceTenantId);
    if (row) await assertCanMutateItem(prisma, row, userId);
    try {
      const prepared = await prepareTransfer({ kind: type, fromTenantId: sourceTenantId,
        toTenantId: targetTenantId, recordId: id,
        toScope: { scopeType: targetScope as 'individual' | 'org', scopeId: targetScopeId },
        expectedRevision: command?.expectedRevision, operationKey,
        principal: { kind: 'user', userId } });
      await commitTransfer(prepared);
    } catch (error) {
      rethrowContinuityError(error);
    }
    return { ok: true };
  }

  await assertCanWriteScope(prisma.client, targetTenantId, targetScope, targetScopeId, userId);

  if (isArtifactType(type)) {
    const operationId = requireOperationId(command);
    const operationKey = `web:artifact:transfer:${operationId}`;
    const receipt = await prisma.client.continuityOperation.findFirst({ where: {
      tenantId: { in: tenantIds }, operationKey,
    } });
    const saved = receipt?.resultJson as { fromTenantId?: string } | undefined;
    if (saved?.fromTenantId && command?.sourceTenantId
      && saved.fromTenantId !== command.sourceTenantId) {
      throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT',
        message: 'The operation key belongs to another source tenant' });
    }
    const rows = await prisma.client.artifact.findMany({ where: {
      id, tenantId: { in: tenantIds }, artifactType: type,
    } });
    const sourceTenantId = saved?.fromTenantId ?? command?.sourceTenantId
      ?? (rows.length === 1 ? rows[0]!.tenantId : null);
    if (!sourceTenantId || !tenantIds.includes(sourceTenantId)) {
      if (rows.length > 1) throw new ConflictException('The source tenant is ambiguous');
      throw new NotFoundException('Item not found');
    }
    const source = rows.find((row) => row.tenantId === sourceTenantId);
    if (source) await assertCanMutateItem(prisma, source, userId);
    try {
      const prepared = await prepareArtifactTransfer({ fromTenantId: sourceTenantId,
        toTenantId: targetTenantId, artifactId: id,
        toScope: { scopeType: targetScope as 'individual' | 'org', scopeId: targetScopeId },
        operationKey, principal: { kind: 'user', userId } });
      if (sourceTenantId === targetTenantId || !prepared.source) {
        await commitArtifactTransfer(prepared);
      } else {
        const artifactStorageKey = `${targetTenantId}/artifacts/${id}/revisions/${randomUUID()}`;
        const uploadStorageKeys = prepared.uploads.map((upload) => ({ id: upload.id,
          storageKey: `${targetTenantId}/uploads/${upload.id}/source/${randomUUID()}` }));
        const stagedKeys = [artifactStorageKey, ...uploadStorageKeys.map((upload) => upload.storageKey)];
        for (const key of stagedKeys) await queueArtifactStorageCleanup(targetTenantId, key);
        try {
          const { body } = await getObjectBuffer(prepared.source.storageKey);
          await putObject(artifactStorageKey, body, prepared.source.mimeType);
          for (const upload of prepared.uploads) {
            const copy = uploadStorageKeys.find((item) => item.id === upload.id)!;
            const object = await getObjectBuffer(upload.storageKey);
            await putObject(copy.storageKey, object.body, object.contentType);
          }
          const result = await commitArtifactTransfer(prepared,
            { artifactStorageKey, uploadStorageKeys });
          if (result.alreadyApplied) {
            for (const key of stagedKeys) await releaseArtifactStorageCleanup(targetTenantId, key);
          }
        } catch (error) {
          for (const key of stagedKeys) await releaseArtifactStorageCleanup(targetTenantId, key);
          throw error;
        }
      }
    } catch (error) {
      rethrowContinuityError(error);
    }
    await dispatchArtifactOutbox({ tenantId: sourceTenantId,
      enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
      new Logger('moveKnowledgeItem').warn(`Could not dispatch artifact jobs for ${id}: ${(error as Error).message}`);
    });
  } else {
    throw new BadRequestException(`Cannot move knowledge items of type: ${type}`);
  }
  return { ok: true };
}
