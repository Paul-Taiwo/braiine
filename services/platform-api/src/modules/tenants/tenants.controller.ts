import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { TenantGuard } from '../auth/guards/tenant.guard.js';
import type { RequestWithAuthContext } from '../auth/types/auth-request-context.js';
import { TenantsService } from './tenants.service.js';

@ApiTags('tenants')
@Controller('tenants')
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  @ApiOperation({ summary: 'Create organization', description: 'Creates a new org workspace. The caller becomes the owner.' })
  @ApiBearerAuth('access-token')
  @UseGuards(JwtAuthGuard)
  @Post()
  async createOrganization(
    @Body() body: { name: string },
    @Req() req: RequestWithAuthContext,
  ) {
    return this.tenantsService.createOrganization(req.sessionUser!.id, body.name);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Rename organization', description: 'Owner/admin only. Cannot rename personal workspaces.' })
  @ApiBearerAuth('access-token')
  @Patch()
  async renameOrganization(
    @Body() body: { name: string },
    @Req() req: RequestWithAuthContext,
  ) {
    return this.tenantsService.renameOrganization(req.sessionUser!.tenantId, req.sessionUser!.id, body.name);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Delete organization', description: 'Owner only. Cannot delete personal workspaces. Cascades all data.' })
  @ApiBearerAuth('access-token')
  @Delete()
  async deleteOrganization(@Req() req: RequestWithAuthContext) {
    return this.tenantsService.deleteOrganization(req.sessionUser!.tenantId, req.sessionUser!.id);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Invite member', description: 'Invite a user by email to your workspace. Owner/admin only.' })
  @ApiBearerAuth('access-token')
  @Post('members/invite')
  async inviteMember(
    @Body() body: { email: string; role?: string },
    @Req() req: RequestWithAuthContext,
  ) {
    const { id: actorId, tenantId } = req.sessionUser!;
    const { inviteId } = await this.tenantsService.inviteMember(tenantId, actorId, body.email, body.role ?? 'member');
    return { inviteId };
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'List members', description: 'Lists current members and pending invites.' })
  @ApiBearerAuth('access-token')
  @Get('members')
  async listMembers(@Req() req: RequestWithAuthContext) {
    const { id: actorId, tenantId } = req.sessionUser!;
    return this.tenantsService.listMembers(tenantId, actorId);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Remove member', description: 'Removes a member. Blocked if removing last owner.' })
  @ApiBearerAuth('access-token')
  @Delete('members/:userId')
  async removeMember(
    @Param('userId') targetUserId: string,
    @Req() req: RequestWithAuthContext,
  ) {
    const { id: actorId, tenantId } = req.sessionUser!;
    return this.tenantsService.removeMember(tenantId, actorId, targetUserId);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Update member role', description: 'Changes a member\'s role. Owner/admin only. Cannot demote the last owner.' })
  @ApiBearerAuth('access-token')
  @Patch('members/:userId/role')
  async updateRole(
    @Param('userId') targetUserId: string,
    @Body() body: { role: string },
    @Req() req: RequestWithAuthContext,
  ) {
    const { id: actorId, tenantId } = req.sessionUser!;
    return this.tenantsService.updateMemberRole(tenantId, actorId, targetUserId, body.role);
  }

  @UseGuards(JwtAuthGuard, TenantGuard)
  @ApiOperation({ summary: 'Revoke invite', description: 'Cancels a pending invite. Owner/admin only.' })
  @ApiBearerAuth('access-token')
  @Delete('invites/:inviteId')
  async revokeInvite(
    @Param('inviteId') inviteId: string,
    @Req() req: RequestWithAuthContext,
  ) {
    const { id: actorId, tenantId } = req.sessionUser!;
    return this.tenantsService.revokeInvite(tenantId, actorId, inviteId);
  }
}
