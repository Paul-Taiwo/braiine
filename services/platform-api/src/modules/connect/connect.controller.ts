import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { ConnectService } from './connect.service.js';

@ApiTags('connect')
@Controller('connect')
@UseGuards(JwtAuthGuard, TenantGuard)
export class ConnectController {
  constructor(private readonly connectService: ConnectService) {}

  @ApiOperation({ summary: 'Get MCP config', description: 'Returns the MCP connection config with auth instructions.' })
  @ApiBearerAuth('access-token')
  @Get('mcp-config')
  getMcpConfig(@Req() req: RequestWithAuthContext) {
    return this.connectService.getMcpConfig(req.sessionUser!.tenantId);
  }
}
