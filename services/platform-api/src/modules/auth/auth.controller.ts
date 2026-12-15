import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { BadRequestException, Controller, Get, Param, Post, Body, Req, Res, Headers, UnauthorizedException, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import type { Request, Response } from 'express';
import type { SessionDto } from '@one-brain/contracts';
import { csrfUtils } from '../../infra/csrf/csrf.js';
import { AuthService } from './auth.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { ResendVerificationDto } from './dto/resend-verification.dto.js';
import { AcceptInviteDto } from './dto/accept-invite.dto.js';
import { AddPasswordDto } from './dto/add-password.dto.js';
import type { RequestWithAuthContext } from './types/auth-request-context.js';

function isSafeReturnTo(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const target = new URL(value);
    const apiBase = new URL(process.env.OAUTH_CALLBACK_BASE_URL ?? 'http://localhost:4010');
    const frontend = new URL(process.env.FRONTEND_URL ?? 'http://localhost:8761');
    return target.host === apiBase.host || target.host === frontend.host;
  } catch {
    return false;
  }
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  private setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
    const isProd = process.env.NODE_ENV === 'production';
    const sameSite = isProd ? 'none' : 'lax';
    res.cookie('session', accessToken, {
      httpOnly: true,
      secure: isProd,
      sameSite,
      maxAge: 15 * 60 * 1000,
      path: '/',
    });
    res.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure: isProd,
      sameSite,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/auth',
    });
    // Retire the old cookie path so /auth/refresh cannot receive two values
    // with the same name after an existing browser session rotates.
    res.clearCookie('refresh_token', { path: '/auth/refresh' });
  }

  private clearAuthCookies(res: Response) {
    res.clearCookie('session', { path: '/' });
    res.clearCookie('refresh_token', { path: '/auth' });
    res.clearCookie('refresh_token', { path: '/auth/refresh' });
  }

  @ApiOperation({ summary: 'Start OAuth flow', description: 'Returns a redirect URL to the OAuth provider (google | github)' })
  @ApiResponse({ status: 200, description: '{ url: string }' })
  @Post('oauth/:provider/start')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  oauthStart(
    @Param('provider') provider: 'google' | 'github',
    @Body('redirectUri') redirectUri: string,
    @Body('flow') flow: string | undefined,
    @Body('mcpCallback') mcpCallback: string | undefined,
    @Body('returnTo') returnTo: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (provider !== 'google' && provider !== 'github') {
      throw new BadRequestException('Invalid OAuth provider');
    }
    const safeReturnTo = isSafeReturnTo(returnTo) ? returnTo : undefined;
    const { url, state } = this.authService.buildOauthStart(provider, redirectUri, flow, mcpCallback, safeReturnTo);

    res.cookie('oauth_state', state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 5 * 60 * 1000,
      path: '/',
    });

    return { url };
  }

  @ApiOperation({ summary: 'OAuth callback', description: 'Handles provider redirect, sets auth cookies, redirects to dashboard or authorize page' })
  @Get('oauth/:provider/callback')
  async oauthCallback(
    @Param('provider') provider: 'google' | 'github',
    @Req() req: RequestWithAuthContext & { cookies?: Record<string, string> },
    @Res() res: Response,
  ) {
    const url = new URL(`http://localhost${(req as unknown as { url: string }).url}`);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const storedState = req.cookies?.oauth_state;

    if (!code || !state || !storedState || state !== storedState) {
      throw new BadRequestException('Invalid OAuth callback: state mismatch');
    }

    const stateData = this.authService.parseOauthState(state);
    const { accessToken, refreshToken } = await this.authService.handleOauthCallback(provider, code);

    res.clearCookie('oauth_state', { path: '/' });
    this.setAuthCookies(res, accessToken, refreshToken);

    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:8761';

    if (stateData.flow === 'mcp') {
      const parsed = this.authService.parseSessionUser(accessToken);
      if (parsed) {
        const workspaces = await this.authService.listUserWorkspaces(parsed.id);
        if (workspaces.length > 1 && stateData.mcpCallback) {
          res.redirect(`${frontendUrl}/authorize?callback=${encodeURIComponent(stateData.mcpCallback)}`);
          return;
        }
      }
    }

    if (stateData.returnTo && isSafeReturnTo(stateData.returnTo)) {
      res.redirect(stateData.returnTo);
      return;
    }

    res.redirect(`${frontendUrl}/dashboard`);
  }

  @ApiOperation({ summary: 'Refresh access token', description: 'Uses refresh_token cookie to issue a new 15-min access token. Rotates the refresh token.' })
  @ApiResponse({ status: 200, description: '{ ok: true }' })
  @ApiResponse({ status: 401, description: 'Missing or invalid refresh token' })
  @Post('refresh')
  async refresh(
    @Req() req: Request & { cookies?: Record<string, string> },
    @Res({ passthrough: true }) res: Response,
  ) {
    const rawRefreshToken = req.cookies?.refresh_token;
    if (!rawRefreshToken) throw new UnauthorizedException('No refresh token');

    const { accessToken, refreshToken } = await this.authService.refreshAccessToken(rawRefreshToken);
    this.setAuthCookies(res, accessToken, refreshToken);
    return { accessToken };
  }

  @ApiOperation({ summary: 'Logout', description: 'Revokes the login session and clears auth cookies' })
  @Post(['logout', 'refresh/logout'])
  async logout(
    @Req() req: Request & { cookies?: Record<string, string> },
    @Res({ passthrough: true }) res: Response,
  ) {
    const rawRefreshToken = req.cookies?.refresh_token;
    if (rawRefreshToken) {
      await this.authService.revokeRefreshToken(rawRefreshToken);
    }
    const authorizationHeader = req.headers.authorization;
    const bearerToken = typeof authorizationHeader === 'string' && authorizationHeader.startsWith('Bearer ')
      ? authorizationHeader.slice('Bearer '.length).trim()
      : undefined;
    await this.authService.revokeAccessSession(req.cookies?.session ?? bearerToken);
    this.clearAuthCookies(res);
    return { ok: true };
  }

  @ApiOperation({
    summary: 'Get CSRF token',
    description:
      'Issues a fresh CSRF token + sets the matching cookie. Clients must call this once before any POST/PUT/PATCH/DELETE and send the returned token in the X-CSRF-Token header.',
  })
  @Get('csrf-token')
  getCsrfToken(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // generateCsrfToken sets the csrf_token cookie on res and returns
    // the matching token for the body. The client stores the token and
    // sends it back as X-CSRF-Token; the browser sends the cookie
    // automatically; the middleware checks they match.
    const csrfToken = csrfUtils.generateCsrfToken(
      req as unknown as Parameters<typeof csrfUtils.generateCsrfToken>[0],
      res as unknown as Parameters<typeof csrfUtils.generateCsrfToken>[1],
    );
    return { csrfToken };
  }

  @ApiOperation({ summary: 'Get current session', description: 'Returns authenticated user + tenant context. Reads from cookie or Authorization header.' })
  @ApiBearerAuth('access-token')
  @Get('session')
  async getSession(
    @Headers('authorization') authorizationHeader: string | undefined,
    @Req() request: RequestWithAuthContext,
  ): Promise<SessionDto> {
    const cookieToken = request.cookies?.session;
    const bearerToken = authorizationHeader?.startsWith('Bearer ')
      ? authorizationHeader.slice('Bearer '.length).trim()
      : undefined;
    const token = cookieToken ?? bearerToken;

    const sessionUser = this.authService.parseSessionUser(token);
    request.sessionUser = sessionUser ?? undefined;
    return this.authService.buildSession(sessionUser);
  }

  // ── Email / password auth ─────────────────────────────────────────

  @ApiOperation({ summary: 'Register with email + password', description: 'Creates account and sends verification email. JWT not issued until email verified.' })
  @ApiResponse({ status: 201, description: '{ ok: true, userId: string }' })
  @ApiResponse({ status: 409, description: 'EMAIL_EXISTS — account already exists with this email' })
  @Post('register')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async register(@Body() dto: RegisterDto) {
    const { userId } = await this.authService.register(dto.email, dto.password, dto.name);
    return { ok: true, userId };
  }

  @ApiOperation({ summary: 'Verify email', description: 'Consumes verification token from email. Issues access + refresh tokens on success.' })
  @Post('email/verify')
  async verifyEmail(@Body() dto: VerifyEmailDto, @Res({ passthrough: true }) res: Response) {
    const { accessToken, refreshToken } = await this.authService.verifyEmail(dto.token);
    this.setAuthCookies(res, accessToken, refreshToken);
    return { accessToken };
  }

  @ApiOperation({ summary: 'Resend verification email', description: 'Throttled at 3/hour per email. Always returns 200 to prevent enumeration.' })
  @Post('email/verify/resend')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async resendVerification(@Body() dto: ResendVerificationDto) {
    await this.authService.resendVerification(dto.email);
    return { ok: true };
  }

  @ApiOperation({ summary: 'Login', description: 'Sets access + refresh token cookies. Rate limited: 5 failures/IP/15min → 429.' })
  @ApiResponse({ status: 200, description: '{ ok: true }' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiResponse({ status: 403, description: 'Email not verified' })
  @ApiResponse({ status: 429, description: 'Too many failed attempts' })
  @Post('login')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async login(@Body() dto: LoginDto, @Req() req: RequestWithAuthContext, @Res({ passthrough: true }) res: Response) {
    const ip = req.ip ?? 'unknown';
    const { accessToken, refreshToken } = await this.authService.login(dto.email, dto.password, ip, dto.preferredTenantId);
    this.setAuthCookies(res, accessToken, refreshToken);
    return { accessToken };
  }

  @ApiOperation({ summary: 'Accept team invite', description: 'Consumes invite token. Auto-joins if user exists, creates account if not. Issues JWT on success.' })
  @Post('invite/accept')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async acceptInvite(
    @Body() dto: AcceptInviteDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { accessToken, refreshToken } = await this.authService.acceptInvite(dto.token, dto.password, dto.name);
    this.setAuthCookies(res, accessToken, refreshToken);
    return { accessToken };
  }

  @ApiOperation({ summary: 'Add password (OAuth users)', description: 'For users who signed up via OAuth and want to add a password. Throws 409 PASSWORD_ALREADY_SET if already set.' })
  @ApiBearerAuth('access-token')
  @Post('password/add')
  async addPassword(@Body() dto: AddPasswordDto, @Req() req: RequestWithAuthContext) {
    const cookieToken = req.cookies?.session;
    const user = this.authService.parseSessionUser(cookieToken);
    if (!user) throw new UnauthorizedException();
    await this.authService.addPassword(user.id, dto.newPassword);
    return { ok: true };
  }

  @ApiOperation({ summary: 'Change password', description: 'Requires current password. Use /password/add if no password is set yet.' })
  @ApiBearerAuth('access-token')
  @Post('password/change')
  async changePassword(@Body() dto: ChangePasswordDto, @Req() req: RequestWithAuthContext) {
    const cookieToken = req.cookies?.session;
    const user = this.authService.parseSessionUser(cookieToken);
    if (!user) throw new UnauthorizedException();
    await this.authService.changePassword(user.id, dto.currentPassword, dto.newPassword);
    return { ok: true };
  }

  @ApiOperation({ summary: 'Forgot password', description: 'Sends reset email. Always returns 200 — no enumeration.' })
  @Post('password/forgot')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    await this.authService.forgotPassword(dto.email);
    return { ok: true };
  }

  @ApiOperation({ summary: 'Reset password', description: 'Consumes reset token (1hr TTL, single-use) and sets new password.' })
  @Post('password/reset')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    await this.authService.resetPassword(dto.token, dto.newPassword);
    return { ok: true };
  }

  @ApiOperation({ summary: 'List user workspaces' })
  @ApiBearerAuth('access-token')
  @UseGuards(JwtAuthGuard)
  @Get('workspaces')
  async listWorkspaces(@Req() req: RequestWithAuthContext) {
    return this.authService.listUserWorkspaces(req.sessionUser!.id);
  }

  @ApiOperation({ summary: 'Switch active workspace' })
  @ApiBearerAuth('access-token')
  @UseGuards(JwtAuthGuard)
  @Post('switch-tenant')
  async switchTenant(
    @Req() req: RequestWithAuthContext,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { tenantId: string },
  ) {
    const { accessToken, refreshToken } = await this.authService.switchTenant(req.sessionUser!.id, body.tenantId);
    this.setAuthCookies(res, accessToken, refreshToken);
    return { accessToken };
  }
}
