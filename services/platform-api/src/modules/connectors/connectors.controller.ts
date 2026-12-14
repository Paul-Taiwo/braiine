import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { ConnectorsService } from './connectors.service.js';

@ApiTags('connectors')
@Controller('connectors')
export class ConnectorsController {
  constructor(private readonly connectorsService: ConnectorsService) {}

  @ApiOperation({ summary: 'List available connector kinds' })
  @ApiBearerAuth('access-token')
  @Get()
  @UseGuards(JwtAuthGuard, TenantGuard)
  listKinds() {
    return this.connectorsService.listKinds();
  }

  @ApiOperation({ summary: 'Get the OAuth authorize URL for a connector' })
  @ApiBearerAuth('access-token')
  @Get(':kind/authorize-url')
  @UseGuards(JwtAuthGuard, TenantGuard)
  authorizeUrl(@Param('kind') kind: string, @Req() req: RequestWithAuthContext) {
    return this.connectorsService.buildAuthorizeUrl({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      kind,
    });
  }

  @ApiOperation({
    summary: 'OAuth callback',
    description: 'Target workspace comes from the signed state, not the session cookie.',
  })
  @Get(':kind/callback')
  @UseGuards(JwtAuthGuard)
  async callback(
    @Param('kind') kind: string,
    @Query('code') code: string,
    @Query('state') state: string,
    @Query() query: Record<string, unknown>,
    @Req() req: RequestWithAuthContext,
    @Res() res: Response,
  ) {
    if (!code || !state) throw new BadRequestException('code and state are required');
    const parsed = this.connectorsService.verifyState(state);
    if (parsed.kind !== kind) throw new BadRequestException('State/kind mismatch');
    if (parsed.userId !== req.sessionUser?.id) {
      throw new ForbiddenException('This connection was started in a different session');
    }
    const conn = await this.connectorsService.createConnectionFromCallback({
      ...parsed,
      code,
      query: Object.fromEntries(
        Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
    });
    const webAppUrl = process.env.WEB_APP_URL ?? 'http://localhost:3000';
    res.redirect(`${webAppUrl}/connections?connected=${conn.id}`);
  }

  @ApiOperation({ summary: 'List connections for the workspace' })
  @ApiBearerAuth('access-token')
  @Get('connections')
  @UseGuards(JwtAuthGuard, TenantGuard)
  listConnections(@Req() req: RequestWithAuthContext) {
    return this.connectorsService.listConnections(req.sessionUser!.tenantId);
  }

  @ApiOperation({ summary: 'Disconnect a connection (tombstones its roots)' })
  @ApiBearerAuth('access-token')
  @Delete('connections/:id')
  @UseGuards(JwtAuthGuard, TenantGuard)
  disconnect(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.connectorsService.disconnect({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      connectionId: id,
    });
  }

  @ApiOperation({ summary: 'List syncable roots offered by the source' })
  @ApiBearerAuth('access-token')
  @Get('connections/:id/root-candidates')
  @UseGuards(JwtAuthGuard, TenantGuard)
  rootCandidates(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.connectorsService.listRootCandidates({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      connectionId: id,
    });
  }

  @ApiOperation({ summary: 'Select a root to sync (enforces the plan source limit)' })
  @ApiBearerAuth('access-token')
  @Post('connections/:id/roots')
  @UseGuards(JwtAuthGuard, TenantGuard)
  addRoot(
    @Param('id') id: string,
    @Body() body: { externalId: string; title: string; rootType: string; extractFacts?: boolean },
    @Req() req: RequestWithAuthContext,
  ) {
    return this.connectorsService.addRoot({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      connectionId: id,
      externalId: body.externalId,
      title: body.title,
      rootType: body.rootType,
      extractFacts: body.extractFacts,
    });
  }

  @ApiOperation({ summary: 'Stop syncing a root (tombstone)' })
  @ApiBearerAuth('access-token')
  @Delete('connections/:id/roots/:rootId')
  @UseGuards(JwtAuthGuard, TenantGuard)
  removeRoot(
    @Param('id') id: string,
    @Param('rootId') rootId: string,
    @Req() req: RequestWithAuthContext,
  ) {
    return this.connectorsService.removeRoot({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      connectionId: id,
      rootId,
    });
  }

  @ApiOperation({ summary: 'Sync run history for a connection' })
  @ApiBearerAuth('access-token')
  @Get('connections/:id/runs')
  @UseGuards(JwtAuthGuard, TenantGuard)
  listRuns(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.connectorsService.listRuns({
      tenantId: req.sessionUser!.tenantId,
      connectionId: id,
    });
  }

  @ApiOperation({ summary: 'Manually trigger a sync of all roots on a connection' })
  @ApiBearerAuth('access-token')
  @Post('connections/:id/sync')
  @UseGuards(JwtAuthGuard, TenantGuard)
  triggerSync(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.connectorsService.triggerSync({
      tenantId: req.sessionUser!.tenantId,
      userId: req.sessionUser!.id,
      connectionId: id,
    });
  }
}
