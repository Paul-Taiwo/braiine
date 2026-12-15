import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { KnowledgeTaskStatusUpdateSchema } from '@one-brain/contracts';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { KnowledgeService, type ItemOrigin } from './knowledge.service.js';
import { UploadService } from './upload/upload.service.js';
import { UploadOptionsDto } from './upload/upload.dto.js';
import { BulkDeleteKnowledgeDto, CreateKnowledgeItemDto, KnowledgeOperationDto,
  KnowledgeRevisionCommandDto, MoveKnowledgeItemDto, UpdateKnowledgeItemDto } from './dto/knowledge.dto.js';

function parseOrigin(origin: unknown): ItemOrigin | undefined {
  if (origin === undefined) return undefined;
  if (origin === 'personal' || origin === 'org') return origin;
  throw new BadRequestException('origin must be personal or org');
}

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

  @ApiOperation({ summary: 'Search knowledge files', description: 'Name search across skills, documents, data and synced files the caller can see. q is 2 to 100 characters; limit is at most 50.' })
  @ApiBearerAuth('access-token')
  @Get('search')
  search(
    @Req() req: RequestWithAuthContext,
    @Query('q') q?: string,
    @Query('scope') scope?: string,
    @Query('limit') limit?: string,
  ) {
    return this.knowledgeService.search(
      req.sessionUser!.tenantId,
      req.sessionUser!.id,
      { q: typeof q === 'string' ? q : undefined, scope: typeof scope === 'string' ? scope : undefined, limit: Number(limit) || undefined },
      req.sessionUser!.personalTenantId,
    );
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
    @Query('origin') origin?: string,
  ) {
    return this.knowledgeService.getItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id,
      parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Create knowledge item' })
  @ApiBearerAuth('access-token')
  @Post('items')
  createItem(@Req() req: RequestWithAuthContext, @Body() body: CreateKnowledgeItemDto) {
    return this.knowledgeService.createItem(req.sessionUser!.tenantId, req.sessionUser!.id, body, req.sessionUser!.personalTenantId);
  }

  @ApiOperation({ summary: 'Update knowledge item' })
  @ApiBearerAuth('access-token')
  @Patch('items/:id')
  updateItem(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Query('type') type: string,
    @Body() body: UpdateKnowledgeItemDto,
    @Query('origin') origin?: string,
  ) {
    return this.knowledgeService.updateItem(id, type, req.sessionUser!.tenantId, body, req.sessionUser!.personalTenantId, req.sessionUser!.id,
      parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Update task status with an observed revision' })
  @ApiBearerAuth('access-token')
  @Patch('items/:id/task-status')
  updateTaskStatus(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @Query('origin') origin?: string,
  ) {
    const parsed = KnowledgeTaskStatusUpdateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid task status update');
    return this.knowledgeService.updateTaskStatus(id, req.sessionUser!.tenantId, parsed.data, req.sessionUser!.personalTenantId, req.sessionUser!.id,
      parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Archive item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/archive')
  archiveItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string,
    @Body() body: KnowledgeRevisionCommandDto, @Query('origin') origin?: string) {
    return this.knowledgeService.archiveItem(id, type, req.sessionUser!.tenantId,
      req.sessionUser!.personalTenantId, req.sessionUser!.id, body, parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Hard-delete item', description: 'Permanently removes the item, its R2/S3 object (for artifacts), and any vector_records produced by chunk indexing. Use archive for the recoverable variant.' })
  @ApiBearerAuth('access-token')
  @Delete('items/:id')
  deleteItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string,
    @Body() body: KnowledgeRevisionCommandDto, @Query('origin') origin?: string) {
    return this.knowledgeService.deleteItem(id, type, req.sessionUser!.tenantId,
      req.sessionUser!.personalTenantId, req.sessionUser!.id, body, parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Bulk hard-delete items', description: 'Permanently removes a set of items. Each entry must include both id and type so we can route to the correct table. Returns the number of rows actually deleted.' })
  @ApiBearerAuth('access-token')
  @Post('items/bulk-delete')
  bulkDeleteItems(
    @Req() req: RequestWithAuthContext,
    @Body() body: BulkDeleteKnowledgeDto,
  ) {
    return this.knowledgeService.bulkDeleteItems(body.items ?? [], req.sessionUser!.tenantId,
      req.sessionUser!.personalTenantId, req.sessionUser!.id,
      { operationId: body.operationId });
  }

  @ApiOperation({ summary: 'Restore archived item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/restore')
  restoreItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string,
    @Body() body: KnowledgeRevisionCommandDto, @Query('origin') origin?: string) {
    return this.knowledgeService.restoreItem(id, type, req.sessionUser!.tenantId,
      req.sessionUser!.personalTenantId, req.sessionUser!.id, body, parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Duplicate item' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/duplicate')
  duplicateItem(@Req() req: RequestWithAuthContext, @Param('id') id: string, @Query('type') type: string,
    @Body() body: KnowledgeOperationDto, @Query('origin') origin?: string) {
    return this.knowledgeService.duplicateItem(id, type, req.sessionUser!.tenantId, req.sessionUser!.id,
      req.sessionUser!.personalTenantId, body.operationId, parseOrigin(origin));
  }

  @ApiOperation({ summary: 'Move item to folder' })
  @ApiBearerAuth('access-token')
  @Post('items/:id/move')
  moveItem(
    @Req() req: RequestWithAuthContext,
    @Param('id') id: string,
    @Query('type') type: string,
    @Body() body: MoveKnowledgeItemDto,
  ) {
    return this.knowledgeService.moveItem(id, type, req.sessionUser!.tenantId,
      req.sessionUser!.id, body.targetScope, body.targetScopeId,
      req.sessionUser!.personalTenantId,
      { expectedRevision: body.expectedRevision,
        operationId: body.operationId, sourceTenantId: body.sourceTenantId });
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
    @Query('origin') origin?: string,
  ) {
    return this.knowledgeService.getItemUrl(id, req.sessionUser!.tenantId, req.sessionUser!.personalTenantId, req.sessionUser!.id,
      parseOrigin(origin));
  }
}
