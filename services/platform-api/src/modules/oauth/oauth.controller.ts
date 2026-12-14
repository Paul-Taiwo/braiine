import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { renderConsentPage } from './consent.template.js';
import { OAuthService } from './oauth.service.js';
import { RegisterClientDto } from './dto/register.dto.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';

type CookieRequest = Request & { cookies?: Record<string, string> };

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function externalIssuer(req: Request): string {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const proto = forwardedProto ?? req.protocol;
  const host = forwardedHost ?? req.get('host');
  return `${proto}://${host}`;
}

@ApiTags('oauth')
@Controller()
export class OAuthController {
  constructor(
    private readonly oauth: OAuthService,
    private readonly prisma: PrismaService,
  ) {}

  @ApiOperation({ summary: 'OAuth 2.1 authorization server metadata (RFC 8414)' })
  @Get('.well-known/oauth-authorization-server')
  @Header('Cache-Control', 'public, max-age=3600')
  authorizationServerMetadata(@Req() req: Request) {
    return this.oauth.buildAuthorizationServerMetadata(externalIssuer(req));
  }

  @ApiOperation({ summary: 'Register a new MCP client (RFC 7591 dynamic client registration)' })
  @Post('oauth/register')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(201)
  async register(@Body() body: RegisterClientDto) {
    return this.oauth.registerClient(body);
  }

  @ApiOperation({
    summary: 'Authorization endpoint',
    description: 'Renders a consent screen for an authenticated user; otherwise redirects to /signin with return_to.',
  })
  @Get('oauth/authorize')
  async authorize(
    @Query('response_type') response_type: string,
    @Query('client_id') client_id: string,
    @Query('redirect_uri') redirect_uri: string,
    @Query('scope') scope: string | undefined,
    @Query('state') state: string | undefined,
    @Query('code_challenge') code_challenge: string,
    @Query('code_challenge_method') code_challenge_method: string,
    @Req() req: CookieRequest,
    @Res() res: Response,
  ) {
    const validated = await this.oauth.validateAuthorizationRequest({
      response_type,
      client_id,
      redirect_uri,
      scope,
      state,
      code_challenge,
      code_challenge_method,
    });

    const session = await this.oauth.parseSessionFromCookie(req.cookies?.session);
    if (!session) {
      const frontend = process.env.FRONTEND_URL ?? 'http://localhost:8761';
      const returnTo = `${externalIssuer(req)}${req.originalUrl}`;
      res.redirect(302, `${frontend}/signin?return_to=${encodeURIComponent(returnTo)}`);
      return;
    }

    const user = await this.prisma.client.user.findUnique({
      where: { id: session.userId },
      select: { email: true },
    });
    if (!user) {
      res.clearCookie('session', { path: '/' });
      const frontend = process.env.FRONTEND_URL ?? 'http://localhost:8761';
      res.redirect(302, `${frontend}/signin`);
      return;
    }

    // Double-submit CSRF token: value lives in both a cookie and a hidden form
    // field. A cross-site forger can set the field but cannot read/set the
    // victim's cookie, so the two can never match for a forged consent POST.
    const csrfToken = randomBytes(32).toString('hex');
    res.cookie('oauth_consent_csrf', csrfToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 10 * 60 * 1000,
    });

    const html = renderConsentPage({
      csrfToken,
      client: validated.client,
      scopes: validated.scopes,
      userEmail: user.email,
      authorizeParams: {
        client_id: validated.client.id,
        redirect_uri: validated.redirectUri,
        scope: validated.scopes.join(' '),
        state: validated.state,
        code_challenge: validated.codeChallenge,
        code_challenge_method: validated.codeChallengeMethod,
        response_type: 'code',
      },
    });

    res
      .status(200)
      .setHeader('Content-Type', 'text/html; charset=utf-8')
      .setHeader('Cache-Control', 'no-store')
      .send(html);
  }

  @ApiOperation({ summary: 'Consent form submission' })
  @Post('oauth/consent')
  @HttpCode(302)
  async consent(
    @Body() body: {
      decision: 'allow' | 'deny';
      response_type: string;
      client_id: string;
      redirect_uri: string;
      scope?: string;
      state?: string;
      code_challenge: string;
      code_challenge_method: string;
      csrf_token?: string;
    },
    @Req() req: CookieRequest,
    @Res() res: Response,
  ) {
    const cookieCsrf = req.cookies?.oauth_consent_csrf;
    if (!cookieCsrf || !body.csrf_token || !safeEqual(cookieCsrf, body.csrf_token)) {
      throw new BadRequestException('Invalid or missing CSRF token');
    }
    res.clearCookie('oauth_consent_csrf', { path: '/' });

    const validated = await this.oauth.validateAuthorizationRequest({
      response_type: body.response_type,
      client_id: body.client_id,
      redirect_uri: body.redirect_uri,
      scope: body.scope,
      state: body.state,
      code_challenge: body.code_challenge,
      code_challenge_method: body.code_challenge_method,
    });

    const session = await this.oauth.parseSessionFromCookie(req.cookies?.session);
    if (!session) {
      const frontend = process.env.FRONTEND_URL ?? 'http://localhost:8761';
      res.redirect(302, `${frontend}/signin`);
      return;
    }

    const redirectUrl = new URL(validated.redirectUri);

    if (body.decision !== 'allow') {
      redirectUrl.searchParams.set('error', 'access_denied');
      redirectUrl.searchParams.set('error_description', 'User denied the request');
      if (validated.state) redirectUrl.searchParams.set('state', validated.state);
      res.redirect(302, redirectUrl.toString());
      return;
    }

    const code = await this.oauth.issueAuthorizationCode({
      clientId: validated.client.id,
      userId: session.userId,
      tenantId: session.tenantId,
      redirectUri: validated.redirectUri,
      scopes: validated.scopes,
      codeChallenge: validated.codeChallenge,
    });

    redirectUrl.searchParams.set('code', code);
    if (validated.state) redirectUrl.searchParams.set('state', validated.state);
    res.redirect(302, redirectUrl.toString());
  }

  @ApiOperation({ summary: 'Token endpoint (auth code + refresh)' })
  @Post('oauth/token')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async token(@Body() body: Record<string, string>) {
    if (!body) throw new BadRequestException({ error: 'invalid_request', error_description: 'Empty body' });

    const grant = body.grant_type;

    if (grant === 'authorization_code') {
      if (!body.code) throw new BadRequestException({ error: 'invalid_request', error_description: 'code is required' });
      if (!body.code_verifier) {
        throw new BadRequestException({ error: 'invalid_request', error_description: 'code_verifier is required (PKCE)' });
      }
      if (!body.client_id) {
        throw new BadRequestException({ error: 'invalid_request', error_description: 'client_id is required' });
      }
      if (!body.redirect_uri) {
        throw new BadRequestException({ error: 'invalid_request', error_description: 'redirect_uri is required' });
      }

      return this.oauth.exchangeAuthorizationCode({
        code: body.code,
        code_verifier: body.code_verifier,
        client_id: body.client_id,
        redirect_uri: body.redirect_uri,
      });
    }

    if (grant === 'refresh_token') {
      if (!body.refresh_token) {
        throw new BadRequestException({ error: 'invalid_request', error_description: 'refresh_token is required' });
      }
      if (!body.client_id) {
        throw new BadRequestException({ error: 'invalid_request', error_description: 'client_id is required' });
      }
      return this.oauth.exchangeRefreshToken({
        refresh_token: body.refresh_token,
        client_id: body.client_id,
      });
    }

    throw new BadRequestException({
      error: 'unsupported_grant_type',
      error_description: `Unsupported grant_type: ${grant}`,
    });
  }

  @ApiOperation({ summary: 'Revoke a token (RFC 7009)' })
  @Post('oauth/revoke')
  @HttpCode(200)
  async revoke(@Body() body: { token: string; token_type_hint?: string }) {
    if (!body?.token) throw new BadRequestException({ error: 'invalid_request', error_description: 'token is required' });
    await this.oauth.revokeToken(body);
    return {};
  }
}
