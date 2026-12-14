import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { deleteObject } from '@one-brain/storage';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { deleteArtifactRows } from '../knowledge-mutations.js';
import { resolveTenantIds } from '../tenant-resolution.js';

export type FolderKind = 'skills' | 'docs' | 'data';
const VALID_KINDS = new Set<string>(['skills', 'docs', 'data']);

export type FolderDto = {
  id: string;
  name: string;
  description: string | null;
  folderKind: string;
  parentId: string | null;
  scopeType: string;
  scopeId: string;
  createdBy: string;
  itemCount: number;
  childCount: number;
  createdAt: string;
  updatedAt: string;
};

@Injectable()
export class FolderService {
  constructor(private readonly prisma: PrismaService) {}

  async listFolders(
    tenantId: string,
    userId: string,
    kind?: string,
    parentId?: string | null,
    scopeType?: string,
    scopeId?: string,
    personalTenantId?: string,
  ): Promise<FolderDto[]> {
    const ptid = personalTenantId && personalTenantId !== tenantId ? personalTenantId : undefined;
    const where: Record<string, unknown> = {};
    const isPersonalScope = scopeType === 'individual' || scopeType === 'personal';

    if (isPersonalScope) {
      where.tenantId = ptid ?? tenantId;
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scopeType === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else if (ptid) {
      where.OR = [
        { tenantId: ptid, scopeType: 'individual', scopeId: userId },
        { tenantId, scopeType: 'org' },
      ];
    } else {
      where.tenantId = tenantId;
      where.OR = [
        { scopeType: 'individual', scopeId: userId },
        { scopeType: 'org' },
      ];
    }
    if (kind) where.folderKind = kind;
    if (parentId === 'root') where.parentId = null;
    else if (parentId) where.parentId = parentId;

    const folders = await this.prisma.client.knowledgeFolder.findMany({
      where,
      include: {
        _count: {
          select: {
            artifacts: { where: { visibility: { not: 'archived' } } },
            children: true,
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    return folders.map((f) => ({
      id: f.id,
      name: f.name,
      description: f.description,
      folderKind: f.folderKind,
      parentId: f.parentId,
      scopeType: f.scopeType,
      scopeId: f.scopeId,
      createdBy: f.createdBy,
      itemCount: f._count.artifacts,
      childCount: f._count.children,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
    }));
  }

  async getFolder(tenantId: string, folderId: string, personalTenantId?: string): Promise<FolderDto> {
    const tenantIds = personalTenantId && personalTenantId !== tenantId ? [tenantId, personalTenantId] : [tenantId];
    const f = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, tenantId: { in: tenantIds } },
      include: {
        _count: {
          select: {
            artifacts: { where: { visibility: { not: 'archived' } } },
            children: true,
          },
        },
      },
    });
    if (!f) throw new NotFoundException('Folder not found');

    return {
      id: f.id,
      name: f.name,
      description: f.description,
      folderKind: f.folderKind,
      parentId: f.parentId,
      scopeType: f.scopeType,
      scopeId: f.scopeId,
      createdBy: f.createdBy,
      itemCount: f._count.artifacts,
      childCount: f._count.children,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
    };
  }

  async createFolder(
    tenantId: string,
    userId: string,
    input: { name: string; description?: string; folderKind: string; parentId?: string; scopeType?: string; scopeId?: string },
    personalTenantId?: string,
  ): Promise<FolderDto> {
    const scopeType = input.scopeType ?? 'individual';
    const effectiveTenantId = (scopeType === 'individual' && personalTenantId) ? personalTenantId : tenantId;
    if (!VALID_KINDS.has(input.folderKind)) {
      throw new BadRequestException(`Invalid folder kind: ${input.folderKind}. Must be: skills, docs, or data`);
    }

    if (input.parentId) {
      // Scope the parent lookup to the caller's tenants and require it to live in
      // the same tenant as the child — otherwise a folder could be parented under
      // another tenant's folder (probe + cascade-delete vector).
      const parent = await this.prisma.client.knowledgeFolder.findFirst({
        where: { id: input.parentId, tenantId: { in: resolveTenantIds(tenantId, personalTenantId) } },
      });
      if (!parent) throw new BadRequestException('Parent folder not found');
      if (parent.tenantId !== effectiveTenantId) {
        throw new BadRequestException('Parent folder must be in the same scope as the child');
      }
      if (parent.folderKind !== input.folderKind) {
        throw new BadRequestException('Child folder must have the same kind as parent');
      }
    }

    const id = `folder_${randomUUID()}`;
    await this.prisma.client.knowledgeFolder.create({
      data: {
        id,
        tenantId: effectiveTenantId,
        name: input.name,
        description: input.description ?? null,
        folderKind: input.folderKind,
        parentId: input.parentId ?? null,
        scopeType,
        scopeId: input.scopeId ?? userId,
        createdBy: userId,
      },
    });

    return this.getFolder(effectiveTenantId, id, personalTenantId);
  }

  async updateFolder(
    tenantId: string,
    folderId: string,
    input: { name?: string; description?: string },
    personalTenantId?: string,
  ): Promise<FolderDto> {
    const existing = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, tenantId: { in: resolveTenantIds(tenantId, personalTenantId) } },
      select: { id: true, tenantId: true },
    });
    if (!existing) throw new NotFoundException('Folder not found');

    await this.prisma.client.knowledgeFolder.update({
      where: { id: folderId },
      data: {
        ...(input.name ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });

    return this.getFolder(existing.tenantId, folderId, personalTenantId);
  }

  async deleteFolder(tenantId: string, folderId: string, personalTenantId?: string): Promise<{ ok: true; deletedArtifacts: number; deletedFolders: number }> {
    const tenantIds = personalTenantId && personalTenantId !== tenantId ? [tenantId, personalTenantId] : [tenantId];
    const existing = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, tenantId: { in: tenantIds } },
      select: { id: true, tenantId: true },
    });
    if (!existing) throw new NotFoundException('Folder not found');

    const ownerTenantId = existing.tenantId;
    const folderIds = await this.collectDescendantFolderIds(ownerTenantId, folderId);

    const artifacts = await this.prisma.client.artifact.findMany({
      where: { tenantId: ownerTenantId, folderId: { in: folderIds } },
      select: { id: true, storageKey: true },
    });
    const artifactIds = artifacts.map((a) => a.id);
    const artifactStorageKeys = artifacts.map((a) => a.storageKey).filter((k): k is string => typeof k === 'string' && k.length > 0);

    const { uploadStorageKeys } = await deleteArtifactRows(this.prisma, artifactIds, ownerTenantId);

    await this.prisma.client.knowledgeFolder.delete({ where: { id: folderId, tenantId: ownerTenantId } });

    await this.deleteStorageObjects([...artifactStorageKeys, ...uploadStorageKeys]);

    return { ok: true, deletedArtifacts: artifactIds.length, deletedFolders: folderIds.length };
  }

  private async collectDescendantFolderIds(tenantId: string, rootId: string): Promise<string[]> {
    const ids: string[] = [rootId];
    let frontier: string[] = [rootId];
    while (frontier.length > 0) {
      const children = await this.prisma.client.knowledgeFolder.findMany({
        where: { tenantId, parentId: { in: frontier } },
        select: { id: true },
      });
      if (children.length === 0) break;
      const childIds = children.map((c) => c.id);
      ids.push(...childIds);
      frontier = childIds;
    }
    return ids;
  }

  private async deleteStorageObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const logger = new Logger('FolderService.deleteStorageObjects');
    await Promise.all(
      keys.map((k) =>
        deleteObject(k).catch((err: unknown) => {
          logger.warn(`Failed to delete storage object ${k}: ${(err as Error).message ?? err}`);
        }),
      ),
    );
  }

  async moveToFolder(tenantId: string, artifactId: string, folderId: string | null, personalTenantId?: string): Promise<{ ok: true }> {
    const tenantIds = resolveTenantIds(tenantId, personalTenantId);
    let folderTenantId: string | undefined;
    if (folderId) {
      const folder = await this.prisma.client.knowledgeFolder.findFirst({
        where: { id: folderId, tenantId: { in: tenantIds } },
        select: { tenantId: true },
      });
      if (!folder) throw new BadRequestException('Target folder not found');
      folderTenantId = folder.tenantId;
    }

    // Constrain the artifact to the folder's tenant (or the caller's tenants when
    // unparenting) and confirm a row actually moved instead of silently no-oping.
    const updated = await this.prisma.client.artifact.updateMany({
      where: { id: artifactId, tenantId: folderTenantId ? folderTenantId : { in: tenantIds } },
      data: { folderId },
    });
    if (updated.count === 0) throw new NotFoundException('Artifact not found in the target scope');

    return { ok: true };
  }
}
