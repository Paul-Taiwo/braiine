import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { getSignedUrl } from '@one-brain/storage';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type {
  KnowledgeItemDto,
  KnowledgeTreeDto,
  PaginatedKnowledgeResponse,
  CreateKnowledgeItemDto,
  UpdateKnowledgeItemDto,
} from './dto/knowledge.dto.js';
import {
  getKnowledgeItem,
  createKnowledgeItem,
  updateKnowledgeItem,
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

const ARTIFACT_TYPES = new Set(['skill', 'doc', 'data', 'template', 'persona']);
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
    const ptid = personalTenantId ?? tenantId;

    const [personalFacts, orgFacts] = await Promise.all([
      this.prisma.client.fact.count({ where: { tenantId: ptid, storedBy: userId } }),
      this.prisma.client.fact.count({ where: { tenantId, storedBy: { not: userId } } }),
    ]);

    const [personalDecisions, orgDecisions] = await Promise.all([
      this.prisma.client.decision.count({ where: { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId } }),
      this.prisma.client.decision.count({ where: { tenantId, scopeType: 'org' } }),
    ]);

    const [personalTasks, orgTasks] = await Promise.all([
      this.prisma.client.task.count({ where: { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId } }),
      this.prisma.client.task.count({ where: { tenantId, scopeType: 'org' } }),
    ]);

    const [personalConventions, orgConventions] = await Promise.all([
      this.prisma.client.convention.count({ where: { tenantId: { in: tids }, scopeType: 'individual', scopeId: userId } }),
      this.prisma.client.convention.count({ where: { tenantId, scopeType: 'org' } }),
    ]);

    const artifactTypes = ['skill', 'doc', 'data', 'template', 'persona'] as const;
    const personalArtifactCounts: Record<string, number> = {};
    const orgArtifactCounts: Record<string, number> = {};
    await Promise.all(artifactTypes.map(async (aType) => {
      const [personal, org] = await Promise.all([
        this.prisma.client.artifact.count({
          where: { tenantId: ptid, scopeType: 'individual', scopeId: userId, artifactType: aType, visibility: { not: 'archived' } },
        }),
        this.prisma.client.artifact.count({
          where: { tenantId, scopeType: 'org', artifactType: aType, visibility: { not: 'archived' } },
        }),
      ]);
      personalArtifactCounts[aType] = personal;
      orgArtifactCounts[aType] = org;
    }));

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
        ...artifactTypes.map((t) => ({ scope, scopeId, type: t, count: counts[t] ?? 0 })),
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
    const ptid = personalTenantId ?? tenantId;
    const PER_TYPE_LIMIT = 200;

    const personalScope = { scopeType: 'individual', scopeId: userId };
    const orgScope = { tenantId, scopeType: 'org' };
    const personalOrOrg = {
      OR: [
        { tenantId: ptid, ...personalScope },
        orgScope,
      ],
    };

    const [facts, decisions, tasks, conventions, artifacts, entities, entityEdges, skillFolders] = await Promise.all([
      this.prisma.client.fact.findMany({
        where: {
          tenantId: { in: tids },
          OR: [
            { tenantId: ptid, storedBy: userId },
            { tenantId, storedBy: { not: userId } },
          ],
        },
        select: { id: true, key: true, category: true, supersedesFactId: true, linkedFactId: true, linkKind: true },
        orderBy: { updatedAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.decision.findMany({
        where: { ...personalOrOrg, status: { not: 'archived' } },
        select: { id: true, title: true, status: true },
        orderBy: { createdAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.task.findMany({
        where: { ...personalOrOrg, status: { not: 'archived' } },
        select: { id: true, title: true, status: true },
        orderBy: { createdAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.convention.findMany({
        where: personalOrOrg,
        select: { id: true, key: true, category: true },
        orderBy: { updatedAt: 'desc' },
        take: PER_TYPE_LIMIT,
      }),
      this.prisma.client.artifact.findMany({
        where: { ...personalOrOrg, visibility: { not: 'archived' } },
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
        where: { tenantId: { in: tids }, folderKind: 'skills' },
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

    if (!type || type === 'all') {
      return this.getAllItems(tenantId, userId, scope, query, skip, limit, folderId, ptid);
    }

    if (isArtifactType(type)) {
      return this.getArtifactItems(tenantId, userId, type, scope, query, skip, limit, folderId, ptid);
    }

    switch (type) {
      case 'fact': return this.getFactItems(tenantId, userId, scope, query, skip, limit, ptid);
      case 'decision': return this.getDecisionItems(tenantId, userId, scope, query, skip, limit, ptid);
      case 'task': return this.getTaskItems(tenantId, userId, scope, query, skip, limit, ptid);
      case 'convention': return this.getConventionItems(tenantId, userId, scope, query, skip, limit, ptid);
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
    orderBy: Record<string, string>,
    mapItem: (item: T) => KnowledgeItemDto,
  ): Promise<PaginatedKnowledgeResponse> {
    const [items, total] = await Promise.all([
      model.findMany({ where, skip, take, orderBy }),
      model.count({ where }),
    ]);
    return paginate(items.map(mapItem), total, skip, take);
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  private async getFactItems(
    tenantId: string, userId: string, scope: string | undefined, query: string | undefined, skip: number, take: number, personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const where: Record<string, unknown> = {};

    // Partition on the fact's own scope columns (not a storedBy heuristic): an
    // individual fact belongs to its owner; an org fact belongs to the workspace.
    if (scope === 'personal') {
      where.tenantId = { in: tids };
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scope === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else {
      where.tenantId = { in: tids };
      where.OR = [
        { scopeType: 'org' },
        { scopeType: 'individual', scopeId: userId },
      ];
    }
    if (query) where.key = { contains: query, mode: 'insensitive' };
    // Hide archived/superseded facts (archive sets validUntil to now).
    where.AND = [{ OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] }];

    return this.paginatedQuery(this.prisma.client.fact, where, skip, take, { updatedAt: 'desc' }, (f) => ({
      id: f.id,
      type: 'fact',
      title: f.key,
      summary: typeof f.valueJson === 'object' ? JSON.stringify(f.valueJson).slice(0, 200) : String(f.valueJson ?? ''),
      scope: { type: f.scopeType === 'individual' ? 'individual' : 'org', id: f.scopeId ?? tenantId },
      tenantOrigin: classifyTenantOrigin(f.tenantId, personalTenantId),
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
      metadata: { confidence: f.confidence?.toNumber() ?? null, category: f.category, memoryTier: f.memoryTier },
    }));
  }

  private async getDecisionItems(
    tenantId: string, userId: string, scope: string | undefined, query: string | undefined, skip: number, take: number, personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const where: Record<string, unknown> = {};

    if (scope === 'personal') {
      where.tenantId = { in: tids };
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scope === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else {
      where.tenantId = { in: tids };
    }
    if (query) where.title = { contains: query, mode: 'insensitive' };
    where.status = { not: 'archived' };

    return this.paginatedQuery(this.prisma.client.decision, where, skip, take, { createdAt: 'desc' }, (d) => ({
      id: d.id,
      type: 'decision',
      title: d.title,
      summary: d.rationale?.slice(0, 200) ?? '',
      scope: { type: d.scopeType, id: d.scopeId },
      tenantOrigin: classifyTenantOrigin(d.tenantId, personalTenantId),
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.createdAt.toISOString(),
      metadata: { status: d.status, rationale: d.rationale },
    }));
  }

  private async getTaskItems(
    tenantId: string, userId: string, scope: string | undefined, query: string | undefined, skip: number, take: number, personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const where: Record<string, unknown> = {};

    if (scope === 'personal') {
      where.tenantId = { in: tids };
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scope === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else {
      where.tenantId = { in: tids };
    }
    if (query) where.title = { contains: query, mode: 'insensitive' };
    where.status = { not: 'archived' };

    return this.paginatedQuery(this.prisma.client.task, where, skip, take, { updatedAt: 'desc' }, (t) => ({
      id: t.id,
      type: 'task',
      title: t.title,
      summary: `Status: ${t.status ?? 'open'}${t.dueAt ? ` | Due: ${t.dueAt.toISOString()}` : ''}`,
      scope: { type: t.scopeType, id: t.scopeId },
      tenantOrigin: classifyTenantOrigin(t.tenantId, personalTenantId),
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      metadata: { status: t.status, assigneeId: t.assigneeId, dueAt: t.dueAt?.toISOString() ?? null },
    }));
  }

  private async getConventionItems(
    tenantId: string, userId: string, scope: string | undefined, query: string | undefined, skip: number, take: number, personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const tids = resolveTenantIds(tenantId, personalTenantId);
    const where: Record<string, unknown> = {};

    if (scope === 'personal') {
      where.tenantId = { in: tids };
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scope === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else {
      where.tenantId = { in: tids };
    }
    if (query) where.key = { contains: query, mode: 'insensitive' };

    return this.paginatedQuery(this.prisma.client.convention, where, skip, take, { updatedAt: 'desc' }, (c) => ({
      id: c.id,
      type: 'convention',
      title: c.key,
      summary: c.value.slice(0, 200),
      scope: { type: c.scopeType, id: c.scopeId },
      tenantOrigin: classifyTenantOrigin(c.tenantId, personalTenantId),
      createdAt: c.updatedAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
      metadata: { source: c.source },
    }));
  }

  private async getAllItems(
    tenantId: string,
    userId: string,
    scope: string | undefined,
    query: string | undefined,
    skip: number,
    take: number,
    folderId?: string,
    personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    // Folders are an artifact-only concept. Facts/decisions/tasks/conventions
    // have no folderId column, so when the caller scopes to a specific folder
    // we must NOT include them — otherwise every folder leaks every memory
    // item in the tenant. The "root" sentinel and unset folderId both mean
    // "no folder filter," in which case we return the full mix.
    const isFolderScoped = folderId !== undefined && folderId !== 'root';

    if (isFolderScoped) {
      return this.getArtifactItems(tenantId, userId, undefined, scope, query, skip, take, folderId, personalTenantId);
    }

    // Fetch the top (skip+take) of each type so the globally-ranked page is always
    // reachable within the union, and sum each type's real total for an accurate count
    // (previously capped at 100/type, making deeper items unreachable and total wrong).
    const window = skip + take;
    const [facts, decisions, tasks, conventions, artifacts] = await Promise.all([
      this.getFactItems(tenantId, userId, scope, query, 0, window, personalTenantId),
      this.getDecisionItems(tenantId, userId, scope, query, 0, window, personalTenantId),
      this.getTaskItems(tenantId, userId, scope, query, 0, window, personalTenantId),
      this.getConventionItems(tenantId, userId, scope, query, 0, window, personalTenantId),
      this.getArtifactItems(tenantId, userId, undefined, scope, query, 0, window, folderId, personalTenantId),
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
    tenantId: string, userId: string, artifactType: string | undefined, scope: string | undefined, query: string | undefined, skip: number, take: number, folderId?: string, personalTenantId?: string,
  ): Promise<PaginatedKnowledgeResponse> {
    const baseFilters: Record<string, unknown> = { visibility: { not: 'archived' } };
    if (artifactType) baseFilters.artifactType = artifactType;
    if (query) baseFilters.name = { contains: query, mode: 'insensitive' };
    if (folderId === 'root') baseFilters.folderId = null;
    else if (folderId) baseFilters.folderId = folderId;

    let where: Record<string, unknown>;

    const ptid = personalTenantId ?? tenantId;

    if (folderId && folderId !== 'root') {
      where = { ...baseFilters, tenantId: personalTenantId ? { in: [tenantId, personalTenantId] } : tenantId };
    } else if (scope === 'personal') {
      where = { ...baseFilters, tenantId: ptid, scopeType: 'individual', scopeId: userId };
    } else if (scope === 'org') {
      where = { ...baseFilters, tenantId, scopeType: 'org' };
    } else if (personalTenantId) {
      where = {
        ...baseFilters,
        OR: [
          { tenantId: personalTenantId, scopeType: 'individual', scopeId: userId },
          { tenantId, scopeType: 'org' },
        ],
      };
    } else {
      where = {
        ...baseFilters,
        tenantId,
        OR: [
          { scopeType: 'individual', scopeId: userId },
          { scopeType: 'org' },
        ],
      };
    }

    const result = await this.paginatedQuery(this.prisma.client.artifact, where, skip, take, { updatedAt: 'desc' }, (a) => ({
      id: a.id,
      type: a.artifactType,
      title: a.name,
      summary: a.description?.slice(0, 200) ?? '',
      scope: { type: a.scopeType, id: a.scopeId },
      tenantOrigin: classifyTenantOrigin(a.tenantId, personalTenantId),
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
      metadata: { visibility: a.visibility, storageKey: a.storageKey },
    }));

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
          createdAt: { gte: new Date(Date.now() - PENDING_MAX_AGE_MS) },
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
          metadata: { visibility: u.status, storageKey: '' },
        });
      }
      result.total += pendingUploads.length;
    }

    return result;
  }

  async getItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
    return getKnowledgeItem(this.prisma, id, type, tenantId, this.contentCache, personalTenantId, requesterId);
  }

  async createItem(tenantId: string, userId: string, input: CreateKnowledgeItemDto, personalTenantId?: string): Promise<KnowledgeItemDto> {
    return createKnowledgeItem(this.prisma, tenantId, userId, input, personalTenantId);
  }

  async updateItem(id: string, type: string, tenantId: string, input: UpdateKnowledgeItemDto, personalTenantId?: string, requesterId?: string): Promise<KnowledgeItemDto> {
    return updateKnowledgeItem(this.prisma, id, type, tenantId, input, this.contentCache, personalTenantId, requesterId);
  }

  async archiveItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
    return archiveKnowledgeItem(this.prisma, id, type, tenantId, personalTenantId, requesterId);
  }

  async deleteItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
    return deleteKnowledgeItem(this.prisma, id, type, tenantId, personalTenantId, requesterId);
  }

  async bulkDeleteItems(items: Array<{ id: string; type: string }>, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true; deleted: number }> {
    return bulkDeleteKnowledgeItems(this.prisma, items, tenantId, personalTenantId, requesterId);
  }

  async restoreItem(id: string, type: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ ok: true }> {
    return restoreKnowledgeItem(this.prisma, id, type, tenantId, personalTenantId, requesterId);
  }

  async duplicateItem(id: string, type: string, tenantId: string, userId: string, personalTenantId?: string): Promise<KnowledgeItemDto> {
    return duplicateKnowledgeItem(this.prisma, id, type, tenantId, userId, personalTenantId);
  }

  async moveItem(id: string, type: string, tenantId: string, userId: string, targetScope: string, targetScopeId: string, personalTenantId?: string): Promise<{ ok: true }> {
    return moveKnowledgeItem(this.prisma, id, type, tenantId, userId, targetScope, targetScopeId, personalTenantId);
  }

  async getItemUrl(id: string, tenantId: string, personalTenantId?: string, requesterId?: string): Promise<{ url: string }> {
    const tenantIds = personalTenantId && personalTenantId !== tenantId ? [tenantId, personalTenantId] : [tenantId];
    const artifact = await this.prisma.client.artifact.findFirst({ where: { id, tenantId: { in: tenantIds } } });
    if (!artifact || !artifact.storageKey) throw new NotFoundException('Item not found');
    assertScopeAccess(artifact, requesterId);

    // For PDFs, serve the original uploaded file (not the extracted text)
    if (artifact.mimeType === 'application/pdf' || artifact.name.toLowerCase().endsWith('.pdf')) {
      const upload = await this.prisma.client.documentUpload.findFirst({
        where: { artifactId: id, tenantId },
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
