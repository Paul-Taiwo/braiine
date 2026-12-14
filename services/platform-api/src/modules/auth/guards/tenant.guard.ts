import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import type { RequestWithAuthContext } from '../types/auth-request-context.js';

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthContext>();

    if (!request.sessionUser) {
      throw new UnauthorizedException('AUTHENTICATION_REQUIRED');
    }

    const { id: userId, tenantId } = request.sessionUser;

    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId, tenantId } },
      select: { role: true },
    });

    if (!membership) {
      throw new UnauthorizedException('NO_WORKSPACE_ACCESS');
    }

    request.sessionUser.roles = [membership.role];
    request.tenantContext = { tenantId };
    return true;
  }
}
