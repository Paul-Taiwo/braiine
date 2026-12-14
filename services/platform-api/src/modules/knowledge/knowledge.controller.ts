import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { KnowledgeService } from './knowledge.service.js';
import { UploadService } from './upload/upload.service.js';
import { UploadOptionsDto } from './upload/upload.dto.js';

@ApiTags('knowledge')
@Controller('knowledge')
@UseGuards(JwtAuthGuard, TenantGuard)
export class KnowledgeController {
  constructor(
    private readonly knowledgeService: KnowledgeService,
    private readonly uploadService: UploadService,
  ) {}

  @ApiOperation({ summary: 'Get knowledge tree' })
  @ApiBearerAuth('access-token')
  @Get('tree')
  getTree(@Req() req: RequestWithAuthContext) {
    return this.knowledgeService.getTree(req.sessionUser!.tenantId, req.sessionUser!.id, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Get knowledge graph', description: 'Returns nodes (facts, decisions, tasks, conventions, artifacts, entities) and edges (entity edges + fact links) for the active tenant.' })
  @ApiBearerAuth('access-token')
  @Get('graph')
  getGraph(@Req() req: RequestWithAuthContext) {
    return this.knowledgeService.getGraph(req.sessionUser!.tenantId, req.sessionUser!.id, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'List knowledge items', description: 'Filter by type, scope, folderId ("root" for items with no folder, or a folder ID), and search query.' })
  @ApiBearerAuth('access-token')
  @Get('items')
  getItems(
    @Req() req: RequestWithAuthContext,
    @Query('type') type: string,
    @Query('scope') scope?: string,
    @Query('q') query?: string,
    @Query('folderId') folderId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.knowledgeService.getItems(
      req.sessionUser!.tenantId,
      req.sessionUser!.id,
      type,
      scope,
      query,
      Math.max(1, Number(page) || 1),
      Math.min(100, Math.max(1, Number(limit) || 20)),
      folderId,
      req.sessionUser!.personalTenantId,
    );
  }

  @ApiOperation({ summary: 'Get knowledge item' })
  @ApiBearerAuth('access-token')
  @Get('items/:id')
  getItem(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Query('type') type: string,
  ) {
    return this.knowledgeService.getItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Create knowledge item' })
  @ApiBearerAuth('access-token')
  @Post('items')
  createItem(@Req() req: RequestWithAuthContext, @Body() body: { type: string; title: string; content?: string; scopeType?: string; scopeId?: string; metadata?: Record<string, unknown>; folderId?: string; path?: string }) {
    return this.knowledgeService.createItem(req.sessionUser!.tenantId, req.sessionUser!.id, body, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Update knowledge item' })
  @ApiBearerAuth('access-token')
  @Patch('items/:id')
  updateItem(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Query('type') type: string,
    @Body() body: { title?: string; content?: string; metadata?: Record<string, unknown> },
  ) {
    return this.knowledgeService.updateItem(id, type, req.sessionUser!.tenantId, body, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Archive item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/archive')
  archiveItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string) {
    return this.knowledgeService.archiveItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Hard-delete item', description: 'Permanently removes the item, its R2/S3 object (for artifacts), and any vector_records produced by chunk indexing. Use archive for the recoverable variant.' })
  @ApiBearerAuth('access-token')
  @Delete('items/:id')
  deleteItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string) {
    return this.knowledgeService.deleteItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Bulk hard-delete items', description: 'Permanently removes a set of items. Each entry must include both id and type so we can route to the correct table. Returns the number of rows actually deleted.' })
  @ApiBearerAuth('access-token')
  @Post('items/bulk-delete')
  bulkDeleteItems(
    @Req() req: RequestWithAuthContext,
    @Body() body: { items: Array<{ id: string; type: string }> },
  ) {
    return this.knowledgeService.bulkDeleteItems(body.items ?? [], req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Restore archived item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/restore')
  restoreItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string) {
    return this.knowledgeService.restoreItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Duplicate item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/duplicate')
  duplicateItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string) {
    return this.knowledgeService.duplicateItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.id, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Move item to folder' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/move')
  moveItem(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Query('type') type: string,
    @Body() body: { targetScope: string; targetScopeId: string },
  ) {
    return this.knowledgeService.moveItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.id, body.targetScope, body.targetScopeId, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Upload document', description: 'Accepts PDF, DOCX, MD, TXT, CSV, JSON. Stores to S3 and queues async text extraction + embedding.' })
  @ApiBearerAuth('access-token')
  @ApiConsumes('multipart/form-data')
  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  uploadDocument(
    @Req() req: RequestWithAuthContext,
    @UploadedFile() file: Express.Multer.File,
    @Body() options: UploadOptionsDto,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    return this.uploadService.uploadDocument(req.sessionUser!.tenantId, req.sessionUser!.id, file, options);
  }

  @ApiOperation({ summary: 'Replace uploaded file', description: 'Uploads a new version of an existing artifact. Re-extracts text and re-embeds.' })
  @ApiBearerAuth('access-token')
  @ApiConsumes('multipart/form-data')
  @Post('upload/:artifactId/replace')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  replaceFile(
    @Req() req: RequestWithAuthContext,
    @Param('artifactId') artifactId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() options: UploadOptionsDto,
  ) {
    return this.uploadService.replaceFile(req.sessionUser!.tenantId, req.sessionUser!.id, artifactId, file, options);
  }

  @ApiOperation({ summary: 'Get upload status', description: 'Returns processing status: queued, processing, done, or failed.' })
  @ApiBearerAuth('access-token')
  @Get('upload/:id/status')
  getUploadStatus(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
  ) {
    return this.uploadService.getUploadStatus(req.sessionUser!.tenantId, id);
  }

  @ApiOperation({ summary: 'Get signed URL for viewing a file' })
  @ApiBearerAuth('access-token')
  @Get('items/:id/url')
  getItemUrl(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
  ) {
    return this.knowledgeService.getItemUrl(id, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id);
  }
}
