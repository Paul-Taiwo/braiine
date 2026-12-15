import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Body, Controller, Delete, Get, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { SettingsService } from './settings.service.js';
import { ExportService } from './export/export.service.js';

@ApiTags('settings')
@Controller('settings')
@UseGuards(JwtAuthGuard, TenantGuard)
export class SettingsController {
  constructor(
    private readonly settingsService: SettingsService,
    private readonly exportService: ExportService,
  ) {}

  @ApiOperation({ summary: 'Get profile', description: 'Returns user profile including authMethods (all linked auth methods).' })
  @ApiBearerAuth('access-token')
  @Get('profile')
  getProfile(@Req() req: RequestWithAuthContext) {
    return this.settingsService.getProfile(req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Update profile' })
  @ApiBearerAuth('access-token')
  @Patch('profile')
  updateProfile(@Req() req: RequestWithAuthContext, @Body() body: { name?: string }) {
    return this.settingsService.updateProfile(req.sessionUser!.id, body);
  }

  @ApiOperation({ summary: 'Get onboarding state', description: 'Returns the JSON blob driving the new-user product tour. Empty object for users who never started.' })
  @ApiBearerAuth('access-token')
  @Get('onboarding')
  getOnboarding(@Req() req: RequestWithAuthContext) {
    return this.settingsService.getOnboardingState(req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Patch onboarding state', description: 'Shallow-merges the supplied keys into the user state. Body shape is intentionally open; clients control which keys live there.' })
  @ApiBearerAuth('access-token')
  @Patch('onboarding')
  updateOnboarding(@Req() req: RequestWithAuthContext, @Body() body: Record<string, unknown>) {
    return this.settingsService.updateOnboardingState(req.sessionUser!.id, body);
  }

  @ApiOperation({ summary: 'Get current plan' })
  @ApiBearerAuth('access-token')
  @Get('subscription')
  getSubscription(@Req() req: RequestWithAuthContext) {
    return this.settingsService.getSubscription(req.sessionUser!.tenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Get workspace info' })
  @ApiBearerAuth('access-token')
  @Get('workspace')
  getWorkspace(@Req() req: RequestWithAuthContext) {
    return this.settingsService.getWorkspace(req.sessionUser!.tenantId);
  }

  @ApiOperation({ summary: 'Export all data', description: 'Queues a data export. You will receive an email with the download link.' })
  @ApiBearerAuth('access-token')
  @Post('export')
  requestExport(@Req() req: RequestWithAuthContext) {
    return this.settingsService.requestExport(req.sessionUser!.tenantId, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Get export status' })
  @ApiBearerAuth('access-token')
  @Get('export/:id/status')
  getExportStatus(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.exportService.getExportStatus(id, req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Download export file', description: 'Redirects to a presigned S3 URL for the export JSON.' })
  @ApiBearerAuth('access-token')
  @Get('export/:id/download')
  async downloadExport(@Param('id') id: string, @Req() req: RequestWithAuthContext, @Res() res: Response) {
    const signedUrl = await this.exportService.getDownloadUrl(id, req.sessionUser!.id);
    res.redirect(signedUrl);
  }

  @ApiOperation({ summary: 'Delete account', description: 'Blocked if sole tenant owner.' })
  @ApiBearerAuth('access-token')
  @Delete('account')
  deleteAccount(@Req() req: RequestWithAuthContext) {
    return this.settingsService.deleteAccount(req.sessionUser!.id, req.sessionUser!.tenantId);
  }

  @ApiOperation({ summary: 'List MCP clients connected via OAuth' })
  @ApiBearerAuth('access-token')
  @Get('connected-apps')
  listConnectedApps(@Req() req: RequestWithAuthContext) {
    return this.settingsService.listConnectedApps(req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Revoke an OAuth-connected MCP client' })
  @ApiBearerAuth('access-token')
  @Delete('connected-apps/:clientId')
  revokeConnectedApp(@Param('clientId') clientId: string, @Req() req: RequestWithAuthContext) {
    return this.settingsService.revokeConnectedApp(req.sessionUser!.id, clientId);
  }

  @ApiOperation({ summary: 'List auto-capture hook tokens issued by the user' })
  @ApiBearerAuth('access-token')
  @Get('hook-tokens')
  listHookTokens(@Req() req: RequestWithAuthContext) {
    return this.settingsService.listHookTokens(req.sessionUser!.id);
  }

  @ApiOperation({
    summary: 'Rotate a hook token',
    description:
      'Replaces the secret on an existing hook token. The previous credentials file on disk stops working immediately. Returns the new raw token once — it is not retrievable later.',
  })
  @ApiBearerAuth('access-token')
  @Post('hook-tokens/:id/rotate')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  rotateHookToken(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.settingsService.rotateHookToken(req.sessionUser!.id, id);
  }

  @ApiOperation({ summary: 'Revoke a hook token' })
  @ApiBearerAuth('access-token')
  @Delete('hook-tokens/:id')
  revokeHookToken(@Param('id') id: string, @Req() req: RequestWithAuthContext) {
    return this.settingsService.revokeHookToken(req.sessionUser!.id, id);
  }
}
