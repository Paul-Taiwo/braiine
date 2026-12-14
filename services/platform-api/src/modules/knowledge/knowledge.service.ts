import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { getSignedUrl } from '@one-brain/storage';
import { continuityNow } from '@one-brain/continuity-writes';
import type { KnowledgeTaskStatusUpdate } from '@one-brain/contracts';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type {
  KnowledgeItemDto,
  KnowledgeSearchItemDto,
  KnowledgeSearchResponse,
  KnowledgeSearchSection,
  KnowledgeTreeDto,
  PaginatedKnowledgeResponse,
  CreateKnowledgeItemDto,
  UpdateKnowledgeItemDto,
} from './dto/knowledge.dto.js';
import {
  getKnowledgeItem,
  createKnowledgeItem,
  updateKnowledgeItem,
  updateKnowledgeTaskStatus,
  archiveKnowledgeItem,
  bulkDeleteKnowledgeItems,
  deleteKnowledgeItem,
  restoreKnowledgeItem,
  duplicateKnowledgeItem,
  moveKnowledgeItem,
  assertScopeAccess,
} from './knowledge-mutations.js';
import { ContentCacheService } from '../../infra/content-cache/content-cache.service.js';
import { resolveTenantIds, classifyTenantOrigin } from './tenant-resolution.js';
import { CONNECTOR_FOLDER_KIND, artifactRefKey, syncedSourceUrls, type ArtifactRef } from './synced-sources.js';
import { loadAclDenials, notDeniedWhere, type AclDenials, type AclResourceType } from '../../infra/acl/acl-denials.js';

const ARTIFACT_TYPES = new Set(['skill', 'doc', 'data', 'template', 'persona']);
const SEARCH_TYPE_SECTIONS: Record<string, KnowledgeSearchSection> = { skill: 'skills', doc: 'docs', data: 'data' };
const SEARCH_MIN_LENGTH = 2;
const SEARCH_MAX_LENGTH = 100;
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;
const ARTIFACT_SOURCE_PREFIX = 'artifact://';
const TYPE_ALIASES: Record<string, string> = { skills: 'skill', docs: 'doc' };

export type GraphNodeType = 'fact' | 'decision' | 'task' | 'artifact' | 'convention' | 'entity';

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  label: string;
  metadata: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  edgeKind: string;
  weight: number;
}

function normalizeType(type: string): string {
  return TYPE_ALIASES[type] ?? type;
}

function isArtifactType(type: string): boolean {
  return ARTIFACT_TYPES.has(type);
}

type ArtifactRow = {
  id: string; tenantId: string; artifactType: string; name: string; description: string | null;
  scopeType: string; scopeId: string; visibility: string; createdAt: Date; updatedAt: Date;
};

type ItemQuery = {
  find: (skip: number, take: number) => Promise<KnowledgeItemDto[]>;
  count: () => Promise<number>;
};

async function pageOf(query: ItemQuery, skip: number, take: number): Promise<PaginatedKnowledgeResponse> {
  const [items, total] = await Promise.all([query.find(skip, take), query.count()]);
  return paginate(items, total, skip, take);
}

function containsText(text: string) {
  return { contains: text.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
}

function toArtifactItem(a: ArtifactRow, personalTenantId?: string): KnowledgeItemDto {
  return {
    id: a.id,
    type: a.artifactType,
    title: a.name,
    summary: a.description?.slice(0, 200) ?? '',
    scope: { type: a.scopeType, id: a.scopeId },
    tenantOrigin: classifyTenantOrigin(a.tenantId, personalTenantId),
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
    metadata: { visibility: a.visibility },
  };
}

function scopeOnly(tenantId: string, userId: string, scope: string | undefined, personalTenantId?: string) {
  if (scope === 'personal') {
    return { tenantId: { in: resolveTenantIds(tenantId, personalTenantId) }, scopeType: 'individual', scopeId: userId };
  }
  if (scope === 'org') return { tenantId, scopeType: 'org' };
  return visibleItemScope(tenantId, userId, personalTenantId);
}

type Viewer = { tenantId: string; userId: string; scope?: string; personalTenantId?: string; denials: AclDenials };

function scopeWhere(viewer: Viewer, type: AclResourceType) {
  return { AND: [scopeOnly(viewer.tenantId, viewer.userId, viewer.scope, viewer.personalTenantId),
    notDeniedWhere(viewer.denials, type)] };
}

export type ItemOrigin = 'personal' | 'org';
type ItemOwner = { tenantId: string; personalTenantId?: string };

const KNOWLEDGE_RESOURCE_TYPE: Record<string, AclResourceType> = {
  fact: 'fact', decision: 'decision', task: 'task', convention: 'convention', folder: 'folder', artifact: 'artifact',
  skill: 'artifact', doc: 'artifact', data: 'artifact', template: 'artifact', persona: 'artifact',
};

function visibleItemScope(tenantId: string, userId: string, personalTenantId?: string | null) {
  return {
    OR: [
      { tenantId, scopeType: { in: ['org', 'project'] } },
      { tenantId: { in: resolveTenantIds(tenantId, personalTenantId) }, scopeType: 'individual', scopeId: userId },
    ],
  };
}

function paginate(
  items: KnowledgeItemDto[],
  total: number,
  skip: number,
  take: number,
): PaginatedKnowledgeResponse {
  return { items, total, page: Math.floor(skip / take) + 1, limit: take };
}

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contentCache: ContentCacheService,
  ) {}

  async getTree(tenantId: string, userId: string, personalTenantId?: string | null): Promise<KnowledgeTreeDto> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const now = continuityNow();
    const denials = await loadAclDenials(this.prisma, tids, userId);
    const allowed = (type: AclResourceType, where: Record<string, unknown>) =>
      ({ AND: [where, notDeniedWhere(denials, type)] });
    const currentFacts = {
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
      ],
    };

    const [personalFacts, orgFacts] = await Promise.all([
      this.prisma.client.fact.count({ where: allowed('fact', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, ...currentFacts }) }),
      this.prisma.client.fact.count({ where: allowed('fact', { tenantId, scopeType: 'org', ...currentFacts }) }),
    ]);

    const [personalDecisions, orgDecisions] = await Promise.all([
      this.prisma.client.decision.count({ where: allowed('decision', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, status: { not: 'archived' } }) }),
      this.prisma.client.decision.count({ where: allowed('decision', { tenantId, scopeType: 'org', status: { not: 'archived' } }) }),
    ]);

    const [personalTasks, orgTasks] = await Promise.all([
      this.prisma.client.task.count({ where: allowed('task', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, status: { not: 'archived' } }) }),
      this.prisma.client.task.count({ where: allowed('task', { tenantId, scopeType: 'org', status: { not: 'archived' } }) }),
    ]);

    const [personalConventions, orgConventions] = await Promise.all([
      this.prisma.client.convention.count({ where: allowed('convention', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, archivedAt: null }) }),
      this.prisma.client.convention.count({ where: allowed('convention', { tenantId, scopeType: 'org', archivedAt: null }) }),
    ]);

    const artifactTypes = ['skill', 'doc', 'data', 'template', 'persona'] as const;
    const notSynced = { NOT: { folder: { is: { folderKind: CONNECTOR_FOLDER_KIND } } } };
    const personalArtifactCounts: Record<string, number> = {};
    const orgArtifactCounts: Record<string, number> = {};
    await Promise.all(artifactTypes.map(async (aType) => {
      const [personal, org] = await Promise.all([
        this.prisma.client.artifact.count({
          where: allowed('artifact', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, artifactType: aType, visibility: { not: 'archived' }, ...notSynced }),
        }),
        this.prisma.client.artifact.count({
          where: allowed('artifact', { tenantId, scopeType: 'org', artifactType: aType, visibility: { not: 'archived' }, ...notSynced }),
        }),
      ]);
      personalArtifactCounts[aType] = personal;
      orgArtifactCounts[aType] = org;
    }));
    const synced = { visibility: { not: 'archived' }, folder: { is: { folderKind: CONNECTOR_FOLDER_KIND } } };
    const [personalSynced, orgSynced] = await Promise.all([
      this.prisma.client.artifact.count({ where: allowed('artifact', { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId, ...synced }) }),
      this.prisma.client.artifact.count({ where: allowed('artifact', { tenantId, scopeType: 'org', ...synced }) }),
    ]);
    personalArtifactCounts.synced = personalSynced;
    orgArtifactCounts.synced = orgSynced;

    const buildTypes = (scope: 'personal' | 'org', scopeId: string) => {
      const isPersonal = scope === 'personal';
      const facts = isPersonal ? personalFacts : orgFacts;
      const decisions = isPersonal ? personalDecisions : orgDecisions;
      const tasks = isPersonal ? personalTasks : orgTasks;
      const conventions = isPersonal ? personalConventions : orgConventions;
      const counts = isPersonal ? personalArtifactCounts : orgArtifactCounts;
      return [
        { scope, scopeId, type: 'fact', count: facts },
        { scope, scopeId, type: 'decision', count: decisions },
        { scope, scopeId, type: 'task', count: tasks },
        { scope, scopeId, type: 'convention', count: conventions },
        ...[...artifactTypes, 'synced'].map((t) => ({ scope, scopeId, type: t, count: counts[t] ?? 0 })),
      ].filter((t) => t.count > 0);
    };

    return {
      scopes: [
        { scope: 'personal', scopeId: userId, label: 'Personal', types: buildTypes('personal', userId) },
        { scope: 'org', scopeId: tenantId, label: 'Org', types: buildTypes('org', tenantId) },
      ],
    };
  }

  async getGraph(
    tenantId: string,
    userId: string,
    personalTenantId?: string | null,
  ): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const PER_TYPE_LIMIT = 200;
    const visibleScope = visibleItemScope(tenantId, userId, personalTenantId);
    const now = continuityNow();
    const denials = await loadAclDenials(this.prisma, tids, userId);

    const [facts, decisions, tasks, conventions, artifacts, entities, entityEdges, skillFolders] = await Promise.all([
      this.prisma.client.fact.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'fact'),
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
          { archivedAt: null },
        ] },
        select: { id: true, key: true, category: true, supersedesFactId: true, linkedFactId: true, linkKind: true, sourceRef: true },
        orderBy: { updatedAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.decision.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'decision')], status: { not: 'archived' } },
        select: { id: true, title: true, status: true, sourceRef: true },
        orderBy: { createdAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.task.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'task')], status: { not: 'archived' } },
        select: { id: true, title: true, status: true, sourceRef: true },
        orderBy: { createdAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.convention.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'convention')], archivedAt: null },
        select: { id: true, key: true, category: true },
        orderBy: [{ commitOrder: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.artifact.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'artifact')], visibility: { not: 'archived' } },
        select: { id: true, name: true, artifactType: true, folderId: true },
        orderBy: { updatedAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.entity.findMany({
        where: { tenantId: { in: tids } },
        select: { id: true, name: true, entityType: true },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.entityEdge.findMany({
        where: { tenantId: { in: tids } },
        select: { id: true, fromId: true, toId: true, edgeKind: true, weight: true },
        take: PER_TYPE_LIMIT * 4,
      }),
      this.prisma.client.knowledgeFolder.findMany({
        where: { AND: [visibleScope, notDeniedWhere(denials, 'folder')], folderKind: 'skills' },
        select: { id: true, parentId: true },
      }),
    ]);

    const nodes: GraphNode[] = [
      ...facts.map((f) => ({
        id: f.id,
        type: 'fact' as const,
        label: f.key,
        metadata: { category: f.category ?? null },
      })),
      ...decisions.map((d) => ({
        id: d.id,
        type: 'decision' as const,
        label: d.title,
        metadata: { status: d.status },
      })),
      ...tasks.map((t) => ({
        id: t.id,
        type: 'task' as const,
        label: t.title,
        metadata: { status: t.status },
      })),
      ...conventions.map((c) => ({
        id: c.id,
        type: 'convention' as const,
        label: c.key,
        metadata: { category: c.category ?? null },
      })),
      ...artifacts.map((a) => ({
        id: a.id,
        type: 'artifact' as const,
        label: a.name,
        metadata: { artifactType: a.artifactType },
      })),
      ...entities.map((e) => ({
        id: e.id,
        type: 'entity' as const,
        label: e.name,
        metadata: { entityType: e.entityType },
      })),
    ];

    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges: GraphEdge[] = [];

    for (const e of entityEdges) {
      if (!nodeIds.has(e.fromId) || !nodeIds.has(e.toId)) continue;
      edges.push({
        id: e.id,
        source: e.fromId,
        target: e.toId,
        edgeKind: e.edgeKind,
        weight: e.weight,
      });
    }

    for (const f of facts) {
      if (f.supersedesFactId && nodeIds.has(f.supersedesFactId)) {
        edges.push({
          id: `${f.id}-supersedes-${f.supersedesFactId}`,
          source: f.id,
          target: f.supersedesFactId,
          edgeKind: 'supersedes',
          weight: 1,
        });
      }
      if (f.linkedFactId && nodeIds.has(f.linkedFactId)) {
        edges.push({
          id: `${f.id}-${f.linkKind ?? 'related'}-${f.linkedFactId}`,
          source: f.id,
          target: f.linkedFactId,
          edgeKind: f.linkKind ?? 'related_to',
          weight: 1,
        });
      }
    }

    for (const record of [...facts, ...decisions, ...tasks]) {
      const artifactId = record.sourceRef?.startsWith(ARTIFACT_SOURCE_PREFIX)
        ? record.sourceRef.slice(ARTIFACT_SOURCE_PREFIX.length) : null;
      if (!artifactId || !nodeIds.has(artifactId)) continue;
      edges.push({
        id: `${record.id}-derived_from-${artifactId}`,
        source: record.id,
        target: artifactId,
        edgeKind: 'derived_from',
        weight: 1,
      });
    }

    // Skill-membership edges: every artifact whose folderId chains up to a
    // top-level skill folder gets a hub-and-spoke edge to that skill's
    // SKILL.md. Turns "32 floating artifacts" into a readable cluster.
    const parentByFolder = new Map<string, string | null>();
    for (const f of skillFolders) parentByFolder.set(f.id, f.parentId);
    const skillRootByFolder = (folderId: string): string | null => {
      let cur: string | null = folderId;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const parent = parentByFolder.get(cur);
        if (parent === undefined) return null; // not a skills folder
        if (parent === null) return cur; // reached the root
        cur = parent;
      }
      return null;
    };

    const skillRootIds = skillFolders.filter((f) => f.parentId === null).map((f) => f.id);
    const skillMdByRoot = new Map<string, string>();
    if (skillRootIds.length > 0) {
      const skillMds = await this.prisma.client.artifact.findMany({
        where: {
          tenantId: { in: tids },
          folderId: { in: skillRootIds },
          OR: [{ name: 'SKILL.md' }, { path: 'SKILL.md' }],
        },
        select: { id: true, folderId: true },
      });
      for (const m of skillMds) if (m.folderId) skillMdByRoot.set(m.folderId, m.id);
    }

    for (const a of artifacts) {
      if (!a.folderId) continue;
      const root = skillRootByFolder(a.folderId);
      if (!root) continue;
      const hub = skillMdByRoot.get(root);
      if (!hub || hub === a.id) continue;
      if (!nodeIds.has(hub)) continue;
      edges.push({
        id: `${a.id}-member_of-${hub}`,
        source: a.id,
        target: hub,
        edgeKind: 'member_of',
        weight: 1,
      });
    }

    return { nodes, edges };
  }

  async getItems(
    tenantId: string,
    userId: string,
    rawType: string,
    scope: string | undefined,
    query: string | undefined,
    page: number,
    limit: number,
    folderId?: string,
    personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const type = normalizeType(rawType);
    const skip = (page - 1) * limit;
    const ptid = personalTenantId && personalTenantId !== tenantId ? personalTenantId : undefined;
    const viewer = await this.viewer(tenantId, userId, scope, ptid);

    if (!type || type === 'all') {
      return this.getAllItems(viewer, query, skip, limit, folderId);
    }

    if (isArtifactType(type)) {
      return this.getArtifactItems(viewer, type, query, skip, limit, folderId);
    }

    switch (type) {
      case 'fact': return pageOf(this.factQuery(viewer, query), skip, limit);
      case 'decision': return pageOf(this.decisionQuery(viewer, query), skip, limit);
      case 'task': return pageOf(this.taskQuery(viewer, query), skip, limit);
      case 'convention': return pageOf(this.conventionQuery(viewer, query), skip, limit);
      default: throw new BadRequestException(`Unknown knowledge type: ${type}`);
    }
  }

  // Prisma's generated delegate types resist clean parameterization across
  // the 5 different models we call through here, so we accept loose typing
  // on the model and constrain the result via the mapItem generic.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  private async paginatedQuery<T>(
    model: {
      findMany: (args: any) => Promise<T[]>;
      count: (args: any) => Promise<number>;
    },
    where: Record<string, unknown>,
    skip: number,
    take: number,
    orderBy: Record<string, string> | Array<Record<string, string>>,
    mapItem: (item: T) => KnowledgeItemDto,
  ): Promise<PaginatedKnowledgeResponse> {
    const [items, total] = await Promise.all([
      model.findMany({ where, skip, take, orderBy }),
      model.count({ where }),
    ]);
    return paginate(items.map(mapItem), total, skip, take);
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  private factQuery(viewer: Viewer, query: string | undefined): ItemQuery {
    const { tenantId, personalTenantId } = viewer;
    const now = continuityNow();
    const where = {
      ...(query ? { key: containsText(query) } : {}),
      AND: [
        scopeWhere(viewer, 'fact'),
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
      ],
    };
    const fact = this.prisma.client.fact;
    return {
      find: async (skip, take) => (await fact.findMany({ where, skip, take, orderBy: { updatedAt: 'desc' } })).map((f) => ({
        id: f.id,
        type: 'fact',
        title: f.key,
        summary: typeof f.valueJson === 'object' ? JSON.stringify(f.valueJson).slice(0, 200) : String(f.valueJson ?? ''),
        scope: { type: f.scopeType === 'individual' ? 'individual' : 'org', id: f.scopeId ?? tenantId },
        tenantOrigin: classifyTenantOrigin(f.tenantId, personalTenantId),
        createdAt: f.createdAt.toISOString(),
        updatedAt: f.updatedAt.toISOString(),
        metadata: { valueJson: f.valueJson, confidence: f.confidence?.toNumber() ?? null,
          category: f.category, memoryTier: f.memoryTier, revision: f.revision },
      })),
      count: () => fact.count({ where }),
    };
  }

  private decisionQuery(viewer: Viewer, query: string | undefined): ItemQuery {
    const { personalTenantId } = viewer;
    const where = {
      ...scopeWhere(viewer, 'decision'),
      ...(query ? { title: containsText(query) } : {}),
      status: { not: 'archived' },
    };
    const decision = this.prisma.client.decision;
    return {
      find: async (skip, take) => (await decision.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } })).map((d) => ({
        id: d.id,
        type: 'decision',
        title: d.title,
        summary: d.rationale?.slice(0, 200) ?? '',
        scope: { type: d.scopeType, id: d.scopeId },
        tenantOrigin: classifyTenantOrigin(d.tenantId, personalTenantId),
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.createdAt.toISOString(),
        metadata: { status: d.status, rationale: d.rationale, revision: d.revision },
      })),
      count: () => decision.count({ where }),
    };
  }

  private taskQuery(viewer: Viewer, query: string | undefined): ItemQuery {
    const { personalTenantId } = viewer;
    const where = {
      ...scopeWhere(viewer, 'task'),
      ...(query ? { title: containsText(query) } : {}),
      status: { not: 'archived' },
    };
    const task = this.prisma.client.task;
    return {
      find: async (skip, take) => (await task.findMany({ where, skip, take, orderBy: { updatedAt: 'desc' } })).map((t) => ({
        id: t.id,
        type: 'task',
        title: t.title,
        summary: `Status: ${t.status ?? 'open'}${t.dueAt ? ` | Due: ${t.dueAt.toISOString()}` : ''}`,
        scope: { type: t.scopeType, id: t.scopeId },
        tenantOrigin: classifyTenantOrigin(t.tenantId, personalTenantId),
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
        metadata: { status: t.status, assigneeId: t.assigneeId, dueAt: t.dueAt?.toISOString() ?? null,
          revision: t.revision },
      })),
      count: () => task.count({ where }),
    };
  }

  private conventionQuery(viewer: Viewer, query: string | undefined): ItemQuery {
    const { personalTenantId } = viewer;
    const where = {
      archivedAt: null,
      ...scopeWhere(viewer, 'convention'),
      ...(query ? { key: containsText(query) } : {}),
    };
    const convention = this.prisma.client.convention;
    return {
      find: async (skip, take) => (await convention.findMany({ where, skip, take,
        orderBy: [{ commitOrder: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }] })).map((c) => ({
        id: c.id,
        type: 'convention',
        title: c.key,
        summary: c.value.slice(0, 200),
        scope: { type: c.scopeType, id: c.scopeId },
        tenantOrigin: classifyTenantOrigin(c.tenantId, personalTenantId),
        createdAt: c.updatedAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        metadata: { source: c.source },
      })),
      count: () => convention.count({ where }),
    };
  }

  private memoryQueries(viewer: Viewer, query: string | undefined): ItemQuery[] {
    return [this.factQuery, this.decisionQuery, this.taskQuery, this.conventionQuery]
      .map((build) => build.call(this, viewer, query));
  }

  private async viewer(tenantId: string, userId: string, scope?: string, personalTenantId?: string): Promise<Viewer> {
    const denials = await loadAclDenials(this.prisma, resolveTenantIds(tenantId, personalTenantId), userId);
    return { tenantId, userId, scope, personalTenantId, denials };
  }

  private rowsOf(resourceType: AclResourceType, where: Record<string, unknown>): Promise<Array<{ tenantId: string }>> {
    const client = this.prisma.client;
    const select = { tenantId: true } as const;
    switch (resourceType) {
      case 'fact': return client.fact.findMany({ where, select });
      case 'decision': return client.decision.findMany({ where, select });
      case 'task': return client.task.findMany({ where, select });
      case 'convention': return client.convention.findMany({ where, select });
      case 'folder': return client.knowledgeFolder.findMany({ where, select });
      case 'artifact': return client.artifact.findMany({ where, select });
      case 'event': return Promise.resolve([]);
    }
  }

  private async ownerOf(rawType: string, id: string, tenantId: string, userId: string | undefined,
    personalTenantId?: string, origin?: ItemOrigin): Promise<ItemOwner> {
    const resourceType = KNOWLEDGE_RESOURCE_TYPE[normalizeType(rawType)];
    const ptid = personalTenantId && personalTenantId !== tenantId ? personalTenantId : undefined;
    if (!resourceType) return { tenantId, personalTenantId };
    const candidates = origin === 'personal' ? (ptid ? [ptid] : [])
      : origin === 'org' ? [tenantId] : resolveTenantIds(tenantId, ptid);
    const located = { id, tenantId: { in: candidates } };
    if ((await this.rowsOf(resourceType, located)).length === 0) {
      if (origin === undefined) return { tenantId, personalTenantId };
      if (origin === 'org') return { tenantId };
      if (ptid) return { tenantId: ptid, personalTenantId: ptid };
      throw new NotFoundException('Knowledge item not found');
    }
    const readable = userId
      ? await this.rowsOf(resourceType, { AND: [located,
        notDeniedWhere(await loadAclDenials(this.prisma, candidates, userId), resourceType),
        { OR: [{ scopeType: { not: 'individual' } }, { scopeId: userId }] }] })
      : await this.rowsOf(resourceType, located);
    const owners = [...new Set(readable.map((row) => row.tenantId))];
    if (owners.length > 1) {
      throw new ConflictException('This item exists in both your personal workspace and the organization. Pass origin to choose one.');
    }
    const owner = owners[0];
    if (!owner) throw new NotFoundException('Knowledge item not found');
    return owner === ptid ? { tenantId: ptid, personalTenantId: ptid } : { tenantId: owner };
  }

  private async getAllItems(
    viewer: Viewer,
    query: string | undefined,
    skip: number,
    take: number,
    folderId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    // Folders are an artifact-only concept. Facts/decisions/tasks/conventions
    // have no folderId column, so when the caller scopes to a specific folder
    // we must NOT include them — otherwise every folder leaks every memory
    // item in the tenant. The "root" sentinel and unset folderId both mean
    // "no folder filter," in which case we return the full mix.
    const isFolderScoped = folderId !== undefined && folderId !== 'root';

    if (isFolderScoped) {
      return this.getArtifactItems(viewer, undefined, query, skip, take, folderId);
    }

    // Fetch the top (skip+take) of each type so the globally-ranked page is always
    // reachable within the union, and sum each type's real total for an accurate count
    // (previously capped at 100/type, making deeper items unreachable and total wrong).
    const window = skip + take;
    const [facts, decisions, tasks, conventions, artifacts] = await Promise.all([
      ...this.memoryQueries(viewer, query).map((q) => pageOf(q, 0, window)),
      this.getArtifactItems(viewer, undefined, query, 0, window, folderId),
    ]);

    const allItems = [
      ...facts.items,
      ...decisions.items,
      ...tasks.items,
      ...conventions.items,
      ...artifacts.items,
    ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const total = facts.total + decisions.total + tasks.total + conventions.total + artifacts.total;
    return paginate(allItems.slice(skip, skip + take), total, skip, take);
  }

  private async getArtifactItems(
    viewer: Viewer, artifactType: string | undefined, query: string | undefined, skip: number, take: number, folderId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const { tenantId, userId, personalTenantId } = viewer;
    const baseFilters: Record<string, unknown> = { visibility: { not: 'archived' } };
    if (artifactType) baseFilters.artifactType = artifactType;
    if (query) baseFilters.name = containsText(query);
    if (folderId === 'root') baseFilters.folderId = null;
    else if (folderId) baseFilters.folderId = folderId;

    const where = { ...baseFilters, ...scopeWhere(viewer, 'artifact') };

    const refs: ArtifactRef[] = [];
    const result = await this.paginatedQuery(this.prisma.client.artifact, where, skip, take, { updatedAt: 'desc' }, (a) => {
      refs.push({ tenantId: a.tenantId, artifactId: a.id });
      return toArtifactItem(a, personalTenantId);
    });
    const sourceUrls = await syncedSourceUrls(this.prisma, refs);
    result.items = result.items.map((item, index) => {
      const sourceUrl = sourceUrls.get(artifactRefKey(refs[index]));
      return sourceUrl ? { ...item, metadata: { ...item.metadata, externalUrl: sourceUrl } } : item;
    });

    // Include recent pending uploads (queued/processing) so they show immediately.
    // Bounded by an age cutoff so a job orphaned by a crash/Redis outage doesn't
    // linger as a phantom "pending" row forever.
    if (skip === 0) {
      const PENDING_MAX_AGE_MS = 60 * 60 * 1000; // 1h
      const pendingUploads = await this.prisma.client.documentUpload.findMany({
        where: {
          tenantId,
          userId,
          status: { in: ['queued', 'processing'] },
          createdAt: { gte: new Date(continuityNow().getTime() - PENDING_MAX_AGE_MS) },
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      });
      for (const u of pendingUploads) {
        result.items.unshift({
          id: u.id,
          type: 'upload',
          title: u.originalName,
          summary: '',
          scope: { type: 'individual', id: u.userId },
          createdAt: u.createdAt.toISOString(),
          updatedAt: u.updatedAt.toISOString(),
          metadata: { visibility: u.status },
        });
      }
      result.total += pendingUploads.length;
    }

    return result;
  }

  async search(
    tenantId: string,
    userId: string,
    input: { q?: string; scope?: string; limit?: number },
    personalTenantId?: string,
  ): Promise<KnowledgeSearchResponse> {
    const q = input.q?.trim() ?? '';
    if (q.length < SEARCH_MIN_LENGTH || q.length > SEARCH_MAX_LENGTH) {
      throw new BadRequestException(`Search needs ${SEARCH_MIN_LENGTH} to ${SEARCH_MAX_LENGTH} characters`);
    }
    const ptid = personalTenantId && personalTenantId !== tenantId ? personalTenantId : undefined;
    const take = Math.min(SEARCH_MAX_LIMIT, Math.max(1, input.limit ?? SEARCH_DEFAULT_LIMIT));
    const viewer = await this.viewer(tenantId, userId, input.scope, ptid);

    const [artifacts, ...memoryPages] = await Promise.all([
      this.prisma.client.artifact.findMany({
        where: {
          ...scopeWhere(viewer, 'artifact'),
          visibility: { not: 'archived' },
          artifactType: { in: Object.keys(SEARCH_TYPE_SECTIONS) },
          name: containsText(q),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        include: { folder: { select: { id: true, name: true, folderKind: true } } },
      }),
      ...this.memoryQueries(viewer, q).map((query) => query.find(0, take + 1)),
    ]);
    const sourceUrls = await syncedSourceUrls(this.prisma, artifacts.map((a) => ({ tenantId: a.tenantId, artifactId: a.id })));

    const matches: KnowledgeSearchItemDto[] = [
      ...artifacts.map((a) => {
        const item = toArtifactItem(a, ptid);
        const externalUrl = sourceUrls.get(artifactRefKey({ tenantId: a.tenantId, artifactId: a.id }));
        return {
          ...item,
          metadata: externalUrl ? { ...item.metadata, externalUrl } : item.metadata,
          section: a.folder?.folderKind === CONNECTOR_FOLDER_KIND ? 'synced' as const : SEARCH_TYPE_SECTIONS[a.artifactType],
          folder: a.folder ? { id: a.folder.id, name: a.folder.name } : null,
        };
      }),
      ...memoryPages.flat().map((item) => ({ ...item, section: 'data' as const, folder: null })),
    ].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));

    return { items: matches.slice(0, take), hasMore: matches.length > take };
  }

  async getItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string,
    origin?: ItemOrigin): Promise<KnowledgeItemDto> {
    const owner = await this.ownerOf(type, id, tenantId, requesterId, personalTenantId, origin);
    return getKnowledgeItem(this.prisma, id, type, owner.tenantId, this.contentCache, owner.personalTenantId, requesterId);
  }

  async createItem(tenantId: string, userId: string, input: CreateKnowledgeItemDto, personalTenantId?: string): Promise<KnowledgeItemDto> {
    if (input.folderId) await this.ownerOf('folder', input.folderId, tenantId, userId, personalTenantId);
    return createKnowledgeItem(this.prisma, tenantId, userId, input, personalTenantId);
  }

  async updateItem(id: string, type: string, tenantId: string, input: UpdateKnowledgeItemDto, personalTenantId?: string, requesterId?: string,
    origin?: ItemOrigin): Promise<KnowledgeItemDto> {
    const owner = await this.ownerOf(type, id, tenantId, requesterId, personalTenantId, origin);
    return updateKnowledgeItem(this.prisma, id, type, owner.tenantId, input, this.contentCache, owner.personalTenantId, requesterId);
  }

  async updateTaskStatus(id: string, tenantId: string, input: KnowledgeTaskStatusUpdate, personalTenantId?: string, requesterId?: string,
    origin?: ItemOrigin): Promise<KnowledgeItemDto> {
    const owner = await this.ownerOf('task', id, tenantId, requesterId, personalTenantId, origin);
    return updateKnowledgeTaskStatus(this.prisma, id, owner.tenantId, input, owner.personalTenantId, requesterId);
  }

  async archiveItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string,
    command?: { expectedRevision?: number; operationId: string }, origin?: ItemOrigin): Promise<{ ok: true }> {
    const owner = await this.ownerOf(type, id, tenantId, requesterId, personalTenantId, origin);
    return archiveKnowledgeItem(this.prisma, id, type, owner.tenantId, owner.personalTenantId, requesterId, command);
  }

  async deleteItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string,
    command?: { expectedRevision?: number; operationId: string }, origin?: ItemOrigin): Promise<{ ok: true }> {
    const owner = await this.ownerOf(type, id, tenantId, requesterId, personalTenantId, origin);
    return deleteKnowledgeItem(this.prisma, id, type, owner.tenantId, owner.personalTenantId, requesterId, command);
  }

  async bulkDeleteItems(items: Array<{ id: string; type: string; expectedRevision?: number }>,
    tenantId: string, personalTenantId?: string, requesterId?: string,
    command?: { operationId: string }): Promise<{ ok: true; deleted: number }> {
    const owned = [];
    for (const item of items) {
      const owner = await this.ownerOf(item.type, item.id, tenantId, requesterId, personalTenantId);
      owned.push({ ...item, tenantId: owner.tenantId });
    }
    return bulkDeleteKnowledgeItems(this.prisma, owned, tenantId, personalTenantId, requesterId, command);
  }

  async restoreItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string,
    command?: { expectedRevision?: number; operationId: string }, origin?: ItemOrigin): Promise<{ ok: true }> {
    const owner = await this.ownerOf(type, id, tenantId, requesterId, personalTenantId, origin);
    return restoreKnowledgeItem(this.prisma, id, type, owner.tenantId, owner.personalTenantId, requesterId, command);
  }

  async duplicateItem(id: string, type: string, tenantId: string, userId: string, personalTenantId?: string,
    operationId?: string, origin?: ItemOrigin): Promise<KnowledgeItemDto> {
    const owner = await this.ownerOf(type, id, tenantId, userId, personalTenantId, origin);
    return duplicateKnowledgeItem(this.prisma, id, type, owner.tenantId, userId, owner.personalTenantId, operationId);
  }

  async moveItem(id: string, type: string, tenantId: string, userId: string,
    targetScope: string, targetScopeId: string, personalTenantId?: string,
    command?: { expectedRevision?: number; operationId: string; sourceTenantId?: string }): Promise<{ ok: true }> {
    const owner = await this.ownerOf(type, id, tenantId, userId, personalTenantId,
      command?.sourceTenantId === undefined ? undefined
        : classifyTenantOrigin(command.sourceTenantId, personalTenantId));
    return moveKnowledgeItem(this.prisma, id, type, tenantId, userId,
      targetScope, targetScopeId, personalTenantId,
      command ? { ...command, sourceTenantId: command.sourceTenantId ?? owner.tenantId } : command);
  }

  async getItemUrl(id: string, tenantId: string, personalTenantId?: string, requesterId?: string,
    origin?: ItemOrigin): Promise<{ url: string }> {
    const owner = await this.ownerOf('artifact', id, tenantId, requesterId, personalTenantId, origin);
    const artifact = await this.prisma.client.artifact.findFirst({ where: { id,
      tenantId: { in: resolveTenantIds(owner.tenantId, owner.personalTenantId) } } });
    if (!artifact || !artifact.storageKey) throw new NotFoundException('Item not found');
    assertScopeAccess(artifact, requesterId);

    // For PDFs, serve the original uploaded file (not the extracted text)
    if (artifact.mimeType === 'application/pdf' || artifact.name.toLowerCase().endsWith('.pdf')) {
      const upload = await this.prisma.client.documentUpload.findFirst({
        where: { artifactId: id, tenantId: artifact.tenantId },
        orderBy: { createdAt: 'desc' },
      });
      if (upload?.storageKey) {
        const url = await getSignedUrl(upload.storageKey, 3600);
        return { url };
      }
    }

    const url = await getSignedUrl(artifact.storageKey, 3600);
    return { url };
  }
}
