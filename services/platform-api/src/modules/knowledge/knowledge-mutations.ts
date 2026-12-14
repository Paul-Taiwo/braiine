import { Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createArtifact, parseSkillFrontmatter } from '@one-brain/ingest-service';
import { enqueueArtifactIndexJob, type IndexEnqueuer } from './index-enqueuer.js';
import { deleteObject, putObject, getObjectBuffer } from '@one-brain/storage';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import type { KnowledgeItemDto, CreateKnowledgeItemDto, UpdateKnowledgeItemDto } from './dto/knowledge.dto.js';
import { resolveTenantIds, resolveWriteTenantId, classifyTenantOrigin } from './tenant-resolution.js';

const ARTIFACT_TYPES = new Set(['skill', 'doc', 'data', 'template', 'persona']);
const TYPE_ALIASES: Record<string, string> = { skills: 'skill', docs: 'doc' };

function normalizeType(type: string): string {
  return TYPE_ALIASES[type] ?? type;
}

function isArtifactType(type: string): boolean {
  return ARTIFACT_TYPES.has(type);
}

// An individual-scoped item belongs to its owner. A different member who learns the
// id must not be able to read/mutate it. Return NotFound (not Forbidden) so existence
// isn't leaked. Org-scoped items are shared and always pass.
export function assertScopeAccess(
  row: { scopeType?: string | null; scopeId?: string | null } | null | undefined,
  requesterId: string | undefined,
): void {
  if (!row || !requesterId) return;
  if (row.scopeType === 'individual' && row.scopeId !== requesterId) {
    throw new NotFoundException('Knowledge item not found');
  }
}

export async function getKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, contentCache?: ContentCacheService, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds }, artifactType: type } });
    if (!a) throw new NotFoundException('Knowledge item not found');
    assertScopeAccess(a, requesterId);

    let fullContent = a.description ?? '';
    if (contentCache && a.storageKey) {
      try {
        fullContent = await contentCache.getContent(a.storageKey);
      } catch {
        // Best-effort cache fetch — fall back to description-only.
      }
    }

    return {
      id: a.id, type: a.artifactType, title: a.name,
      summary: a.description?.slice(0, 200) ?? '',
      content: fullContent,
      scope: { type: a.scopeType, id: a.scopeId },
      tenantOrigin: classifyTenantOrigin(a.tenantId, personalTenantId),
      createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(),
      metadata: { visibility: a.visibility, storageKey: a.storageKey, parsedMeta: a.parsedMeta },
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
        scope: { type: 'individual', id: f.storedBy ?? tenantId },
        tenantOrigin: classifyTenantOrigin(f.tenantId, personalTenantId),
        createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString(),
        metadata: { valueJson: f.valueJson, confidence: f.confidence?.toNumber() ?? null, category: f.category },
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
        metadata: { rationale: d.rationale, status: d.status },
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
        metadata: { status: t.status, assigneeId: t.assigneeId, dueAt: t.dueAt?.toISOString() ?? null },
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
  const id = randomUUID();
  const type = normalizeType(input.type);
  const scopeType = input.scopeType ?? 'individual';
  const scopeId = input.scopeId ?? userId;
  const effectiveTenantId = resolveWriteTenantId(tenantId, personalTenantId, scopeType);

  if (isArtifactType(type)) {
    const content = input.content ?? '';
    await createArtifact({
      id,
      tenantId: effectiveTenantId,
      name: input.title,
      artifactType: type as 'skill' | 'doc' | 'data' | 'template' | 'persona',
      mimeType: type === 'skill' ? 'text/markdown' : 'text/plain',
      content,
      visibility: 'private',
      scope: { scopeType: scopeType as 'individual' | 'org', scopeId },
      storedBy: userId,
      description: content.slice(0, 200) || undefined,
      index: false,
    });
    await enqueueIndex(effectiveTenantId, id);
    if (input.folderId) {
      const folder = await prisma.client.knowledgeFolder.findFirst({
        where: { id: input.folderId, tenantId: effectiveTenantId },
        select: { id: true },
      });
      if (!folder) throw new BadRequestException('Folder not found in this scope');
    }
    if (input.folderId || input.path) {
      await prisma.client.artifact.update({
        where: { tenantId_id: { tenantId: effectiveTenantId, id } },
        data: {
          ...(input.folderId ? { folderId: input.folderId } : {}),
          ...(input.path ? { path: input.path } : {})
        }
      });
    }
    return getKnowledgeItem(prisma, id, type, effectiveTenantId);
  }

  switch (type) {
    case 'fact':
      await prisma.client.fact.create({
        data: { id, tenantId: effectiveTenantId, key: input.title, valueJson: (input.metadata ?? {}) as object, storedBy: userId },
      });
      return getKnowledgeItem(prisma, id, 'fact', effectiveTenantId);
    case 'convention':
      await prisma.client.convention.create({
        data: { id, tenantId: effectiveTenantId, scopeType, scopeId, key: input.title, value: input.content ?? '', source: 'web-ui' },
      });
      return getKnowledgeItem(prisma, id, 'convention', effectiveTenantId);
    default:
      throw new BadRequestException(`Cannot create knowledge items of type: ${input.type} via web UI`);
  }
}

export async function updateKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, input: UpdateKnowledgeItemDto, contentCache?: ContentCacheService, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const existing = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!existing) throw new NotFoundException('Artifact not found');
    assertScopeAccess(existing, requesterId);
    const ownerTenantId = existing.tenantId;

    const data: Record<string, unknown> = {};
    if (input.title) data.name = input.title;
    if (input.content !== undefined) data.description = input.content.slice(0, 200);

    if (input.content !== undefined) {
      const name = input.title ?? existing.name;
      const storageKey = existing.storageKey || `${ownerTenantId}/artifacts/${id}/${name}`;
      const mimeType = existing.artifactType === 'skill' ? 'text/markdown' : 'text/plain';
      await putObject(storageKey, input.content, mimeType);

      if (contentCache && storageKey) {
        await contentCache.invalidate(storageKey);
      }

      const parsedMeta = existing.artifactType === 'skill' ? parseSkillFrontmatter(input.content) : {};
      data.storageKey = storageKey;
      data.mimeType = mimeType;
      data.sizeBytes = Buffer.byteLength(input.content, 'utf-8');
      data.parsedMeta = parsedMeta;

      await prisma.client.artifact.updateMany({ where: { id, tenantId: ownerTenantId }, data: { ...data, vectorized: false } });
      await enqueueArtifactIndexJob(ownerTenantId, id);
    } else {
      await prisma.client.artifact.updateMany({ where: { id, tenantId: ownerTenantId }, data });
    }

    return getKnowledgeItem(prisma, id, type, tenantId, contentCache, personalTenantId, requesterId);
  }

  switch (type) {
    case 'fact': {
      const existing = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!existing) throw new NotFoundException('Fact not found');
      assertScopeAccess(existing, requesterId);
      const data: Record<string, unknown> = {};
      if (input.title) data.key = input.title;
      if (input.metadata) data.valueJson = input.metadata as object;
      await prisma.client.fact.updateMany({ where: { id, tenantId: existing.tenantId }, data });
      return getKnowledgeItem(prisma, id, 'fact', tenantId, undefined, personalTenantId, requesterId);
    }
    case 'convention': {
      const existing = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
      if (!existing) throw new NotFoundException('Convention not found');
      assertScopeAccess(existing, requesterId);
      const data: Record<string, unknown> = {};
      if (input.title) data.key = input.title;
      if (input.content !== undefined) data.value = input.content;
      await prisma.client.convention.updateMany({ where: { id, tenantId: existing.tenantId }, data });
      return getKnowledgeItem(prisma, id, 'convention', tenantId, undefined, personalTenantId, requesterId);
    }
    default:
      throw new BadRequestException(`Cannot update knowledge items of type: ${type} via web UI`);
  }
}

export async function archiveKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(a, requesterId);
    if (a) await prisma.client.artifact.updateMany({ where: { id, tenantId: a.tenantId }, data: { visibility: 'archived' } });
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(f, requesterId);
    if (f) await prisma.client.fact.updateMany({ where: { id, tenantId: f.tenantId }, data: { validUntil: new Date() } });
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(c, requesterId);
    if (c) await prisma.client.convention.updateMany({ where: { id, tenantId: c.tenantId }, data: { value: `[ARCHIVED] ${c.value}` } });
  } else if (type === 'decision') {
    const d = await prisma.client.decision.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(d, requesterId);
    if (d) await prisma.client.decision.updateMany({ where: { id, tenantId: d.tenantId }, data: { status: 'archived', archivedFromStatus: d.status } });
  } else if (type === 'task') {
    const t = await prisma.client.task.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(t, requesterId);
    if (t) await prisma.client.task.updateMany({ where: { id, tenantId: t.tenantId }, data: { status: 'archived', archivedFromStatus: t.status } });
  }
  return { ok: true };
}

const deleteLogger = new Logger('knowledge-mutations.delete');

export async function deleteKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({
      where: { id, tenantId: { in: tenantIds } },
      select: { id: true, tenantId: true, storageKey: true, scopeType: true, scopeId: true },
    });
    if (!a) return { ok: true };
    assertScopeAccess(a, requesterId);
    const { uploadStorageKeys } = await deleteArtifactRows(prisma, [a.id], a.tenantId);
    await deleteStorageObjects([a.storageKey, ...uploadStorageKeys]);
    return { ok: true };
  }

  // Scope the delete so it can only match org items or the requester's own individual items.
  const ownScope = requesterId ? { OR: [{ scopeType: { not: 'individual' } }, { scopeId: requesterId }] } : {};
  const where = { id, tenantId: { in: tenantIds }, ...ownScope };
  switch (type) {
    case 'fact':
      await prisma.client.fact.deleteMany({ where });
      return { ok: true };
    case 'decision':
      await prisma.client.decision.deleteMany({ where });
      return { ok: true };
    case 'task':
      await prisma.client.task.deleteMany({ where });
      return { ok: true };
    case 'convention':
      await prisma.client.convention.deleteMany({ where });
      return { ok: true };
    default:
      throw new BadRequestException(`Cannot delete knowledge items of type: ${type}`);
  }
}

export async function bulkDeleteKnowledgeItems(
  prisma: PrismaService,
  items: Array<{ id: string; type: string }>,
  tenantId: string,
  personalTenantId?: string,
  requesterId?: string,
): Promise<{ ok: true; deleted: number }> {
  if (items.length > 500) {
    throw new BadRequestException('Cannot delete more than 500 items in one request');
  }
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  // Only org items or the requester's own individual items may be deleted — a member
  // must not bulk-delete another member's individual-scoped items.
  const ownScope = requesterId ? { OR: [{ scopeType: { not: 'individual' } }, { scopeId: requesterId }] } : {};
  let deleted = 0;

  const artifactIds = items.filter((i) => isArtifactType(normalizeType(i.type))).map((i) => i.id);
  if (artifactIds.length > 0) {
    const rows = await prisma.client.artifact.findMany({
      where: { id: { in: artifactIds }, tenantId: { in: tenantIds }, ...ownScope },
      select: { id: true, tenantId: true, storageKey: true },
    });
    if (rows.length > 0) {
      const byTenant = new Map<string, { ids: string[]; keys: string[] }>();
      for (const r of rows) {
        const bucket = byTenant.get(r.tenantId) ?? { ids: [], keys: [] };
        bucket.ids.push(r.id);
        bucket.keys.push(r.storageKey);
        byTenant.set(r.tenantId, bucket);
      }
      for (const [t, { ids, keys }] of byTenant) {
        const { uploadStorageKeys } = await deleteArtifactRows(prisma, ids, t);
        await deleteStorageObjects([...keys, ...uploadStorageKeys]);
        deleted += ids.length;
      }
    }
  }

  for (const i of items) {
    const type = normalizeType(i.type);
    if (isArtifactType(type)) continue;
    const where = { id: i.id, tenantId: { in: tenantIds }, ...ownScope };
    let result: { count: number } | null = null;
    if (type === 'fact') result = await prisma.client.fact.deleteMany({ where });
    else if (type === 'decision') result = await prisma.client.decision.deleteMany({ where });
    else if (type === 'task') result = await prisma.client.task.deleteMany({ where });
    else if (type === 'convention') result = await prisma.client.convention.deleteMany({ where });
    if (result) deleted += result.count;
  }

  return { ok: true, deleted };
}

export async function deleteArtifactRows(
  prisma: PrismaService,
  artifactIds: string[],
  tenantId: string,
): Promise<{ uploadStorageKeys: string[] }> {
  if (artifactIds.length === 0) return { uploadStorageKeys: [] };
  await prisma.client.vectorRecord.deleteMany({
    where: {
      tenantId,
      sourceTable: 'artifacts',
      OR: artifactIds.map((id) => ({ sourceId: { startsWith: `${id}:chunk:` } })),
    },
  });
  const uploads = await prisma.client.documentUpload.findMany({
    where: { tenantId, artifactId: { in: artifactIds } },
    select: { id: true, storageKey: true },
  });
  if (uploads.length > 0) {
    await prisma.client.documentUpload.deleteMany({
      where: { id: { in: uploads.map((u) => u.id) }, tenantId },
    });
  }
  await prisma.client.artifact.deleteMany({ where: { id: { in: artifactIds }, tenantId } });
  return {
    uploadStorageKeys: uploads.map((u) => u.storageKey).filter((k): k is string => typeof k === 'string' && k.length > 0),
  };
}

// Best-effort: failures must not roll back a successful DB delete.
async function deleteStorageObjects(keys: string[]): Promise<void> {
  await Promise.all(
    keys
      .filter((k) => typeof k === 'string' && k.length > 0)
      .map((k) =>
        deleteObject(k).catch((err: unknown) => {
          deleteLogger.warn(`Failed to delete storage object ${k}: ${(err as Error).message ?? err}`);
        }),
      ),
  );
}

export async function restoreKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(a, requesterId);
    if (a) await prisma.client.artifact.updateMany({ where: { id, tenantId: a.tenantId }, data: { visibility: 'active' } });
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(f, requesterId);
    if (f) await prisma.client.fact.updateMany({ where: { id, tenantId: f.tenantId }, data: { validUntil: null } });
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(c, requesterId);
    if (c) await prisma.client.convention.updateMany({ where: { id, tenantId: c.tenantId }, data: { value: c.value.replace(/^\[ARCHIVED\] /, '') } });
  } else if (type === 'decision') {
    const d = await prisma.client.decision.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(d, requesterId);
    if (d) await prisma.client.decision.updateMany({ where: { id, tenantId: d.tenantId }, data: { status: d.archivedFromStatus ?? 'open', archivedFromStatus: null } });
  } else if (type === 'task') {
    const t = await prisma.client.task.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    assertScopeAccess(t, requesterId);
    if (t) await prisma.client.task.updateMany({ where: { id, tenantId: t.tenantId }, data: { status: t.archivedFromStatus ?? 'open', archivedFromStatus: null } });
  }
  return { ok: true };
}

export async function duplicateKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, userId: string, personalTenantId?: string): Promise<KnowledgeItemDto> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  const newId = randomUUID();

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!a) throw new NotFoundException('Item not found');
    assertScopeAccess(a, userId);
    // Copy the underlying object to its own key — sharing the source key means
    // hard-deleting either copy would destroy the other's content.
    const baseName = a.storageKey.split('/').pop() ?? a.name;
    const newKey = `${a.tenantId}/artifacts/${newId}/${baseName}`;
    const { body } = await getObjectBuffer(a.storageKey);
    await putObject(newKey, body, a.mimeType);
    await prisma.client.artifact.create({
      data: {
        id: newId, tenantId: a.tenantId, artifactType: a.artifactType, name: `${a.name} (copy)`,
        description: a.description, storageKey: newKey, mimeType: a.mimeType,
        sizeBytes: a.sizeBytes, chunkCount: a.chunkCount, parsedMeta: a.parsedMeta as object, vectorized: a.vectorized,
        scopeType: a.scopeType, scopeId: a.scopeId, visibility: 'active', storedBy: userId,
        folderId: a.folderId,
      },
    });
    try {
      await enqueueArtifactIndexJob(a.tenantId, newId);
    } catch (err) {
      new Logger('duplicateKnowledgeItem').warn(`Failed to enqueue indexing for duplicated artifact ${newId}: ${(err as Error).message}`);
    }
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!f) throw new NotFoundException('Item not found');
    assertScopeAccess(f, userId);
    await prisma.client.fact.create({
      data: { id: newId, tenantId: f.tenantId, key: `${f.key} (copy)`, valueJson: (f.valueJson ?? {}) as object, storedBy: userId },
    });
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!c) throw new NotFoundException('Item not found');
    assertScopeAccess(c, userId);
    await prisma.client.convention.create({
      data: { id: newId, tenantId: c.tenantId, scopeType: c.scopeType, scopeId: c.scopeId, key: `${c.key} (copy)`, value: c.value, source: 'web-ui' },
    });
  } else {
    throw new BadRequestException(`Cannot duplicate knowledge items of type: ${type} via web UI`);
  }

  return getKnowledgeItem(prisma, newId, type, tenantId, undefined, personalTenantId);
}

export async function moveKnowledgeItem(prisma: PrismaService, id: string, rawType: string, tenantId: string, userId: string, targetScope: string, targetScopeId: string, personalTenantId?: string): Promise<{ ok: true }> {
  const type = normalizeType(rawType);
  const tenantIds = resolveTenantIds(tenantId, personalTenantId);
  const targetTenantId = resolveWriteTenantId(tenantId, personalTenantId, targetScope);

  if (isArtifactType(type)) {
    const a = await prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!a) throw new NotFoundException('Item not found');
    assertScopeAccess(a, userId);
    await prisma.client.artifact.updateMany({ where: { id, tenantId: a.tenantId }, data: { scopeType: targetScope, scopeId: targetScopeId, tenantId: targetTenantId } });
    // Re-home the artifact's vector chunks or they stay retrievable by the old tenant.
    if (targetTenantId !== a.tenantId) {
      await prisma.client.vectorRecord.updateMany({
        where: { tenantId: a.tenantId, sourceTable: 'artifacts', sourceId: { startsWith: `${id}:chunk:` } },
        data: { tenantId: targetTenantId },
      });
    }
  } else if (type === 'convention') {
    const c = await prisma.client.convention.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!c) throw new NotFoundException('Item not found');
    assertScopeAccess(c, userId);
    await prisma.client.convention.updateMany({ where: { id, tenantId: c.tenantId }, data: { scopeType: targetScope, scopeId: targetScopeId, tenantId: targetTenantId } });
  } else if (type === 'fact') {
    const f = await prisma.client.fact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!f) throw new NotFoundException('Item not found');
    assertScopeAccess(f, userId);
    const newStoredBy = targetScope === 'individual' ? targetScopeId : userId;
    await prisma.client.fact.updateMany({ where: { id, tenantId: f.tenantId }, data: { scopeType: targetScope, scopeId: targetScopeId, storedBy: newStoredBy, tenantId: targetTenantId } });
    if (targetTenantId !== f.tenantId) {
      await prisma.client.vectorRecord.updateMany({
        where: { tenantId: f.tenantId, sourceTable: 'facts', sourceId: id },
        data: { tenantId: targetTenantId },
      });
    }
  } else {
    throw new BadRequestException(`Cannot move knowledge items of type: ${type}`);
  }
  return { ok: true };
}
