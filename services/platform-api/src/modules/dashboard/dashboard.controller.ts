import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { DashboardService, ACTIVITY_PAGE_SIZE } from './dashboard.service.js';

@ApiTags('dashboard')
@Controller('dashboard')
@UseGuards(JwtAuthGuard, TenantGuard)
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @ApiOperation({ summary: 'Workspace overview', description: 'Returns activity summary, stats, and onboarding state.' })
  @ApiBearerAuth('access-token')
  @Get('overview')
  getOverview(@Req() req: RequestWithAuthContext) {
    const user = req.sessionUser!;
    return this.dashboardService.getOverview(user.tenantId, user.id, user.personalTenantId);
  }

  @ApiOperation({ summary: 'Paginated activity feed', description: 'Returns a page of recent events with a cursor for the next page.' })
  @ApiBearerAuth('access-token')
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @Get('activity')
  getActivity(
    @Req() req: RequestWithAuthContext,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : ACTIVITY_PAGE_SIZE;
    const user = req.sessionUser!;
    return this.dashboardService.getActivityPage(
      user.tenantId,
      user.id,
      user.personalTenantId,
      cursor,
      Number.isFinite(parsedLimit) ? parsedLimit : ACTIVITY_PAGE_SIZE,
    );
  }
}
