import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../../auth/types/auth-request-context.js';
import { ImportSkillDto, type ImportSkillResponse } from './import.dto.js';
import { SkillImportService } from './import.service.js';

@ApiTags('knowledge')
@UseGuards(JwtAuthGuard, TenantGuard)
@Controller('knowledge/skills')
export class SkillImportController {
  constructor(private readonly skillImportService: SkillImportService) {}

  @ApiOperation({ summary: 'Import a skill folder from a GitHub URL' })
  @ApiBearerAuth('access-token')
  @Post('import')
  async import(@Req() req: RequestWithAuthContext, @Body() body: ImportSkillDto): Promise<ImportSkillResponse> {
    return this.skillImportService.importSkill(req.sessionUser!.tenantId, req.sessionUser!.id, body, req.sessionUser!.personalTenantId);
  }
}
