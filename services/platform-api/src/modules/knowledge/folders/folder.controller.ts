import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../../auth/types/auth-request-context.js';
import { FolderService } from './folder.service.js';

@ApiTags('knowledge/folders')
@Controller('knowledge/folders')
@UseGuards(JwtAuthGuard, TenantGuard)
export class FolderController {
  constructor(private readonly folderService: FolderService) {}

  @ApiOperation({ summary: 'List folders', description: 'Filter by kind (skills/docs/data), parentId ("root" for top-level), scope.' })
  @ApiBearerAuth('access-token')
  @Get()
  listFolders(
    @Req() req: RequestWithAuthContext,
    @Query('kind') kind?: string,
    @Query('parentId') parentId?: string,
    @Query('scopeType') scopeType?: string,
    @Query('scopeId') scopeId?: string,
  ) {
    return this.folderService.listFolders(req.sessionUser!.tenantId, req.sessionUser!.id, kind, parentId, scopeType, scopeId, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Get folder details' })
  @ApiBearerAuth('access-token')
  @Get(':id')
  getFolder(@Req() req: RequestWithAuthContext, @Param('id') id: string) {
    return this.folderService.getFolder(req.sessionUser!.tenantId, req.sessionUser!.id, id, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Create folder' })
  @ApiBearerAuth('access-token')
  @Post()
  createFolder(
    @Req() req: RequestWithAuthContext,
    @Body() body: { name: string; description?: string; folderKind: string; parentId?: string;
      scopeType?: string; scopeId?: string; operationId?: string },
  ) {
    return this.folderService.createFolder(req.sessionUser!.tenantId, req.sessionUser!.id, body, req.sessionUser!.personalTenantId, req.sessionUser!.roles);
  }

  @ApiOperation({ summary: 'Update folder' })
  @ApiBearerAuth('access-token')
  @Patch(':id')
  updateFolder(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Body() body: { name?: string; description?: string | null; operationId?: string },
  ) {
    return this.folderService.updateFolder(req.sessionUser!.tenantId, req.sessionUser!.id, id, body, req.sessionUser!.personalTenantId, req.sessionUser!.roles);
  }

  @ApiOperation({
    summary: 'Delete folder',
    description: 'Cascade hard-delete: removes the folder, all descendant folders, every artifact stored inside the subtree, their indexed vector_records, and the corresponding R2/S3 storage objects. Irreversible.',
  })
  @ApiBearerAuth('access-token')
  @Delete(':id')
  deleteFolder(@Req() req: RequestWithAuthContext, @Param('id') id: string,
    @Body() body?: { operationId?: string }) {
    return this.folderService.deleteFolder(req.sessionUser!.tenantId, req.sessionUser!.id,
      id, req.sessionUser!.personalTenantId, req.sessionUser!.roles, body?.operationId);
  }

  @ApiOperation({ summary: 'Move artifact into folder' })
  @ApiBearerAuth('access-token')
  @Post(':id/items')
  moveToFolder(
    @Req() req: RequestWithAuthContext,
    @Param('id') folderId: string,
    @Body() body: { artifactId: string; operationId?: string },
  ) {
    return this.folderService.moveToFolder(req.sessionUser!.tenantId, req.sessionUser!.id,
      body.artifactId, folderId, req.sessionUser!.personalTenantId,
      req.sessionUser!.roles, body.operationId);
  }

  @ApiOperation({ summary: 'Unparent artifact', description: 'Removes an artifact from any folder (folderId → null).' })
  @ApiBearerAuth('access-token')
  @Post('unparent')
  unparent(
    @Req() req: RequestWithAuthContext,
    @Body() body: { artifactId: string; operationId?: string },
  ) {
    return this.folderService.moveToFolder(req.sessionUser!.tenantId, req.sessionUser!.id,
      body.artifactId, null, req.sessionUser!.personalTenantId,
      req.sessionUser!.roles, body.operationId);
  }
}
