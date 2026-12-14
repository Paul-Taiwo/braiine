import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { commitArtifactReparent, commitFolderCreate, commitFolderDelete,
  commitFolderUpdate, dispatchArtifactOutbox,
  prepareArtifactReparent, prepareFolderCreate, prepareFolderDelete,
  prepareFolderUpdate } from '@one-brain/continuity-writes';
import { deleteObject } from '@one-brain/storage';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { enqueueArtifactIndexJob } from '../index-enqueuer.js';
import { resolveTenantIds } from '../tenant-resolution.js';
import { throwContinuityHttpError } from '../continuity-http-error.js';
import { CONNECTOR_FOLDER_KIND, folderSources, type FolderSource } from '../synced-sources.js';
import { loadAclDenials, notDeniedWhere, type AclDenials } from '../../../infra/acl/acl-denials.js';

export type FolderKind = 'skills' | 'docs' | 'data';
const VALID_KINDS = new Set<string>(['skills', 'docs', 'data']);

function canManageOrg(roles: string[]): boolean {
  return roles.includes('owner') || roles.includes('admin');
}

function rethrowFolderWriteError(error: unknown): never {
  throwContinuityHttpError(error);
}

function folderScope(tenantId: string, userId: string, personalTenantId?: string, mutable = false, roles: string[] = []) {
  return {
    OR: [
      { tenantId: { in: resolveTenantIds(tenantId, personalTenantId) }, scopeType: 'individual', scopeId: userId },
      { tenantId, scopeType: 'project' },
      ...(!mutable || canManageOrg(roles) ? [{ tenantId, scopeType: 'org' }] : []),
    ],
  };
}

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
  source: FolderSource | null;
  createdAt: string;
  updatedAt: string;
};

@Injectable()
export class FolderService {
  constructor(private readonly prisma: PrismaService) {}

  private denials(tenantId: string, userId: string, personalTenantId?: string): Promise<AclDenials> {
    return loadAclDenials(this.prisma, resolveTenantIds(tenantId, personalTenantId), userId);
  }

  async listFolders(
    tenantId: string,
    userId: string,
    kind?: string,
    parentId?: string | null,
    scopeType?: string,
    scopeId?: string,
    personalTenantId?: string,
  ): Promise<FolderDto[]> {
    const where: Record<string, unknown> = {};
    const isPersonalScope = scopeType === 'individual' || scopeType === 'personal';

    if (isPersonalScope) {
      where.tenantId = { in: resolveTenantIds(tenantId, personalTenantId) };
      where.scopeType = 'individual';
      where.scopeId = userId;
    } else if (scopeType === 'org') {
      where.tenantId = tenantId;
      where.scopeType = 'org';
    } else if (scopeType === 'project') {
      where.tenantId = tenantId;
      where.scopeType = 'project';
      if (scopeId) where.scopeId = scopeId;
    } else {
      Object.assign(where, folderScope(tenantId, userId, personalTenantId));
    }
    if (kind) where.folderKind = kind;
    if (parentId === 'root') where.parentId = null;
    else if (parentId) where.parentId = parentId;
    const denials = await this.denials(tenantId, userId, personalTenantId);
    where.AND = [notDeniedWhere(denials, 'folder')];

    const folders = await this.prisma.client.knowledgeFolder.findMany({
      where,
      include: {
        _count: {
          select: {
            artifacts: { where: { visibility: { not: 'archived' }, ...notDeniedWhere(denials, 'artifact') } },
            children: { where: notDeniedWhere(denials, 'folder') },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
    const sources = await folderSources(this.prisma,
      folders.filter((f) => f.folderKind === CONNECTOR_FOLDER_KIND).map((f) => f.id));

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
      source: sources.get(f.id) ?? null,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
    }));
  }

  async getFolder(tenantId: string, userId: string, folderId: string, personalTenantId?: string): Promise<FolderDto> {
    const denials = await this.denials(tenantId, userId, personalTenantId);
    const f = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, ...folderScope(tenantId, userId, personalTenantId), AND: [notDeniedWhere(denials, 'folder')] },
      include: {
        _count: {
          select: {
            artifacts: { where: { visibility: { not: 'archived' }, ...notDeniedWhere(denials, 'artifact') } },
            children: { where: notDeniedWhere(denials, 'folder') },
          },
        },
      },
    });
    if (!f) throw new NotFoundException('Folder not found');
    const sources = f.folderKind === CONNECTOR_FOLDER_KIND ? await folderSources(this.prisma, [f.id]) : new Map();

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
      source: sources.get(f.id) ?? null,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
    };
  }

  async createFolder(
    tenantId: string,
    userId: string,
    input: { name: string; description?: string; folderKind: string; parentId?: string;
      scopeType?: string; scopeId?: string; operationId?: string },
    personalTenantId?: string,
    roles: string[] = [],
  ): Promise<FolderDto> {
    const scopeType = input.scopeType ?? 'individual';
    const effectiveTenantId = (scopeType === 'individual' && personalTenantId) ? personalTenantId : tenantId;
    const scopeId = input.scopeId ?? (scopeType === 'org' ? tenantId : userId);
    if (!VALID_KINDS.has(input.folderKind)) {
      throw new BadRequestException(`Invalid folder kind: ${input.folderKind}. Must be: skills, docs, or data`);
    }
    if (!['individual', 'org', 'project'].includes(scopeType)) throw new BadRequestException('Invalid folder scope');
    if (scopeType === 'individual' && scopeId !== userId) throw new ForbiddenException('Cannot create another user\'s folder');
    if (scopeType === 'org' && !canManageOrg(roles)) throw new ForbiddenException('Org folders require admin access');
    if (scopeType === 'project' && !input.scopeId) throw new BadRequestException('Project folder requires a project ID');
    if (!input.name || !input.operationId || input.operationId.length > 220) {
      throw new BadRequestException('A folder name and bounded operation ID are required');
    }
    const operationId = input.operationId;
    const id = `folder_${createHash('sha256').update(JSON.stringify([
      effectiveTenantId, userId, operationId,
    ])).digest('hex').slice(0, 24)}`;
    try {
      await commitFolderCreate(await prepareFolderCreate({
        tenantId: effectiveTenantId, folderId: id, name: input.name,
        description: input.description, folderKind: input.folderKind as FolderKind,
        parentId: input.parentId,
        scope: { scopeType: scopeType as 'individual' | 'org' | 'project', scopeId },
        operationKey: `web:folder:create:${operationId}`,
        principal: { kind: 'user', userId },
      }));
    } catch (error) {
      rethrowFolderWriteError(error);
    }

    return this.getFolder(tenantId, userId, id, personalTenantId);
  }

  async updateFolder(
    tenantId: string,
    userId: string,
    folderId: string,
    input: { name?: string; description?: string | null; operationId?: string },
    personalTenantId?: string,
    roles: string[] = [],
  ): Promise<FolderDto> {
    const existing = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, ...folderScope(tenantId, userId, personalTenantId, true, roles),
        AND: [notDeniedWhere(await this.denials(tenantId, userId, personalTenantId), 'folder')] },
      select: { id: true, tenantId: true },
    });
    if (!existing) throw new NotFoundException('Folder not found');

    if (input.name === '' || !input.operationId || input.operationId.length > 220) {
      throw new BadRequestException('A non-empty name and bounded operation ID are required');
    }
    try {
      await commitFolderUpdate(await prepareFolderUpdate({ tenantId: existing.tenantId,
        folderId, name: input.name, description: input.description,
        operationKey: `web:folder:update:${input.operationId}`,
        principal: { kind: 'user', userId } }));
    } catch (error) {
      rethrowFolderWriteError(error);
    }

    return this.getFolder(tenantId, userId, folderId, personalTenantId);
  }

  async deleteFolder(tenantId: string, userId: string, folderId: string,
    personalTenantId?: string, roles: string[] = [], operationId?: string): Promise<{ ok: true; deletedArtifacts: number; deletedFolders: number }> {
    const existing = await this.prisma.client.knowledgeFolder.findFirst({
      where: { id: folderId, ...folderScope(tenantId, userId, personalTenantId, true, roles),
        AND: [notDeniedWhere(await this.denials(tenantId, userId, personalTenantId), 'folder')] },
      select: { id: true, tenantId: true, scopeType: true, scopeId: true },
    });
    const operationKey = operationId ? `web:folder:delete:${operationId}` : null;
    const receipts = !existing && operationKey
      ? await this.prisma.client.continuityOperation.findMany({ where: {
        tenantId: { in: resolveTenantIds(tenantId, personalTenantId) }, operationKey,
        principalType: 'user', principalId: userId,
      }, select: { tenantId: true, targetId: true } }) : [];
    const receipt = receipts.find((row) => row.targetId === folderId) ?? receipts[0];
    if (!existing && !receipt) throw new NotFoundException('Knowledge item not found');
    if (!operationId) throw new BadRequestException('An operation ID is required');
    const ownerTenantId = existing?.tenantId ?? receipt!.tenantId;
    let result;
    try {
      result = await commitFolderDelete(await prepareFolderDelete({
        tenantId: ownerTenantId, folderId, operationKey: operationKey!,
        principal: { kind: 'user', userId },
      }));
    } catch (error) {
      rethrowFolderWriteError(error);
    }
    await dispatchArtifactOutbox({ tenantId: ownerTenantId,
      enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
      new Logger('FolderService.deleteFolder').warn(`Could not dispatch artifact cleanup: ${(error as Error).message}`);
    });
    return { ok: true, deletedArtifacts: result.deletedArtifacts,
      deletedFolders: result.deletedFolders };
  }

  async moveToFolder(tenantId: string, userId: string, artifactId: string, folderId: string | null,
    personalTenantId?: string, roles: string[] = [], operationId?: string): Promise<{ ok: true }> {
    const mutableScope = folderScope(tenantId, userId, personalTenantId, true, roles);
    const denials = await this.denials(tenantId, userId, personalTenantId);
    const artifact = await this.prisma.client.artifact.findFirst({
      where: { id: artifactId, ...mutableScope, AND: [notDeniedWhere(denials, 'artifact')] },
      select: { id: true, tenantId: true, scopeType: true, scopeId: true },
    });
    if (!artifact) throw new NotFoundException('Artifact not found');
    if (folderId) {
      const folder = await this.prisma.client.knowledgeFolder.findFirst({
        where: { id: folderId, ...mutableScope, AND: [notDeniedWhere(denials, 'folder')] },
        select: { tenantId: true, scopeType: true, scopeId: true },
      });
      if (!folder) throw new BadRequestException('Target folder not found');
      if (folder.tenantId !== artifact.tenantId || folder.scopeType !== artifact.scopeType || folder.scopeId !== artifact.scopeId) {
        throw new BadRequestException('Folder and item must have the same visibility');
      }
    }

    if (!operationId || operationId.length > 220) throw new BadRequestException('A bounded operation ID is required');
    try {
      await commitArtifactReparent(await prepareArtifactReparent({
        tenantId: artifact.tenantId, artifactId, folderId,
        operationKey: `web:artifact:folder:${operationId}`,
        principal: { kind: 'user', userId },
      }));
    } catch (error) {
      rethrowFolderWriteError(error);
    }

    return { ok: true };
  }
}
