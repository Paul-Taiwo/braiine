import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../auth.service.js';
import type { RequestWithAuthContext } from '../types/auth-request-context.js';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly authService: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthContext>();

    // Try cookie first, then Authorization header
    const cookieToken = request.cookies?.session;
    const authorizationHeader = request.headers.authorization;
    const normalizedHeader =
      typeof authorizationHeader === 'string'
        ? authorizationHeader
        : Array.isArray(authorizationHeader)
          ? authorizationHeader[0]
          : undefined;
    const bearerToken = normalizedHeader?.startsWith('Bearer ')
      ? normalizedHeader.slice('Bearer '.length).trim()
      : undefined;

    const token = cookieToken ?? bearerToken;
    const sessionUser = this.authService.parseSessionUser(token);
    if (!sessionUser) {
      throw new UnauthorizedException('AUTH_REQUIRED');
    }
    if (!(await this.authService.isAccessSessionActive(sessionUser))) {
      throw new UnauthorizedException('SESSION_REVOKED');
    }

    request.sessionUser = sessionUser;
    return true;
  }
}
