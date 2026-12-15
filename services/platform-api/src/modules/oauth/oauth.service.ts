import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { isAccessSessionActive } from '@one-brain/db';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { RegisterClientDto } from './dto/register.dto.js';

const SUPPORTED_SCOPES = ['brain.read', 'brain.write'] as const;
type SupportedScope = (typeof SUPPORTED_SCOPES)[number];

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL = '1h';
const REFRESH_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_EXPIRES_IN = 60 * 60;

function getJwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET env var is required');
  return s;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseScopeString(scope: string | undefined): SupportedScope[] {
  if (!scope) return [...SUPPORTED_SCOPES];
  const requested = scope.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const allowed: SupportedScope[] = [];
  for (const s of requested) {
    if ((SUPPORTED_SCOPES as readonly string[]).includes(s)) allowed.push(s as SupportedScope);
  }
  return allowed.length > 0 ? allowed : [...SUPPORTED_SCOPES];
}

export type RegisteredClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  scope: string;
  token_endpoint_auth_method: 'none';
  grant_types: ['authorization_code', 'refresh_token'];
  response_types: ['code'];
  client_id_issued_at: number;
};

export type IssuedTokenPair = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
};

@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);

  constructor(private readonly prisma: PrismaService) {}

  async registerClient(input: RegisterClientDto): Promise<RegisteredClient> {
    if (input.redirect_uris.length === 0) {
      throw new BadRequestException({ error: 'invalid_redirect_uri', error_description: 'At least one redirect_uri is required' });
    }
    // Accept three redirect_uri shapes per OAuth 2.1 + RFC 8252:
    //   1. https://...                                 (web apps)
    //   2. http://localhost or http://127.0.0.1 ...    (native loopback)
    //   3. any private-use URI scheme (e.g. cursor://, vscode://) for
    //      desktop apps that register a custom URL handler with the OS.
    // PKCE (S256) is already mandatory at /authorize, so the redirect
    // scheme is not the security boundary.
    const DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:']);
    for (const uri of input.redirect_uris) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        throw new BadRequestException({
          error: 'invalid_redirect_uri',
          error_description: `redirect_uri is not a valid URL: ${uri}`,
        });
      }
      if (DANGEROUS_SCHEMES.has(parsed.protocol)) {
        throw new BadRequestException({
          error: 'invalid_redirect_uri',
          error_description: `redirect_uri scheme ${parsed.protocol} is not allowed`,
        });
      }
      if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
        throw new BadRequestException({
          error: 'invalid_redirect_uri',
          error_description: `http:// redirect_uri must use localhost or 127.0.0.1 (got ${uri})`,
        });
      }
    }

    const scopes = parseScopeString(input.scope);
    const clientId = `obc_${randomUUID().replace(/-/g, '')}`;

    const created = await this.prisma.client.oAuthClient.create({
      data: {
        id: clientId,
        name: input.client_name,
        redirectUris: input.redirect_uris,
        scopes,
        registeredVia: 'dcr',
        softwareId: input.software_id,
        softwareVersion: input.software_version,
        logoUri: input.logo_uri,
        clientUri: input.client_uri,
      },
    });

    return {
      client_id: created.id,
      client_name: created.name,
      redirect_uris: created.redirectUris,
      scope: created.scopes.join(' '),
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_id_issued_at: Math.floor(created.createdAt.getTime() / 1000),
    };
  }

  async getClient(clientId: string) {
    const client = await this.prisma.client.oAuthClient.findUnique({ where: { id: clientId } });
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  async validateAuthorizationRequest(params: {
    response_type: string;
    client_id: string;
    redirect_uri: string;
    scope?: string;
    state?: string;
    code_challenge: string;
    code_challenge_method: string;
  }): Promise<{
    client: { id: string; name: string; logoUri: string | null; clientUri: string | null };
    redirectUri: string;
    scopes: string[];
    state: string | undefined;
    codeChallenge: string;
    codeChallengeMethod: 'S256';
  }> {
    if (params.response_type !== 'code') {
      throw new BadRequestException({ error: 'unsupported_response_type' });
    }
    if (!params.client_id) {
      throw new BadRequestException({ error: 'invalid_request', error_description: 'client_id is required' });
    }
    if (!params.redirect_uri) {
      throw new BadRequestException({ error: 'invalid_request', error_description: 'redirect_uri is required' });
    }
    if (!params.code_challenge) {
      throw new BadRequestException({ error: 'invalid_request', error_description: 'code_challenge is required (PKCE)' });
    }
    if (params.code_challenge_method !== 'S256') {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: 'code_challenge_method must be S256',
      });
    }

    const client = await this.prisma.client.oAuthClient.findUnique({ where: { id: params.client_id } });
    if (!client) {
      throw new BadRequestException({ error: 'invalid_client', error_description: 'Unknown client_id' });
    }
    if (!client.redirectUris.includes(params.redirect_uri)) {
      throw new BadRequestException({
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uri does not match any registered URI for this client',
      });
    }

    const requestedScopes = parseScopeString(params.scope);
    const allowedScopes = requestedScopes.filter((s) => client.scopes.length === 0 || client.scopes.includes(s));
    if (allowedScopes.length === 0) {
      throw new BadRequestException({
        error: 'invalid_scope',
        error_description: 'No requested scope is allowed for this client',
      });
    }

    return {
      client: {
        id: client.id,
        name: client.name,
        logoUri: client.logoUri,
        clientUri: client.clientUri,
      },
      redirectUri: params.redirect_uri,
      scopes: allowedScopes,
      state: params.state,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: 'S256',
    };
  }

  async issueAuthorizationCode(params: {
    clientId: string;
    userId: string;
    tenantId: string;
    redirectUri: string;
    scopes: string[];
    codeChallenge: string;
  }): Promise<string> {
    const code = base64UrlEncode(randomBytes(32));
    const codeHash = sha256(code);

    await this.prisma.client.authorizationCode.create({
      data: {
        codeHash,
        clientId: params.clientId,
        userId: params.userId,
        tenantId: params.tenantId,
        redirectUri: params.redirectUri,
        scopes: params.scopes,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: 'S256',
        expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
      },
    });

    return code;
  }

  async exchangeAuthorizationCode(params: {
    code: string;
    code_verifier: string;
    client_id: string;
    redirect_uri: string;
  }): Promise<IssuedTokenPair> {
    const codeHash = sha256(params.code);
    const record = await this.prisma.client.authorizationCode.findUnique({ where: { codeHash } });

    if (!record) throw new BadRequestException({ error: 'invalid_grant', error_description: 'Unknown code' });
    if (record.consumedAt) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Code already used' });
    }
    if (record.expiresAt < new Date()) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Code expired' });
    }
    if (record.clientId !== params.client_id) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'client_id mismatch' });
    }
    if (record.redirectUri !== params.redirect_uri) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }

    const expectedChallenge = base64UrlEncode(createHash('sha256').update(params.code_verifier).digest());
    if (expectedChallenge !== record.codeChallenge) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }

    await this.prisma.client.authorizationCode.update({
      where: { codeHash },
      data: { consumedAt: new Date() },
    });

    return this.issueTokenPair({
      userId: record.userId,
      tenantId: record.tenantId,
      clientId: record.clientId,
      scopes: record.scopes,
    });
  }

  async exchangeRefreshToken(params: {
    refresh_token: string;
    client_id: string;
  }): Promise<IssuedTokenPair> {
    const tokenHash = sha256(params.refresh_token);
    const record = await this.prisma.client.refreshToken.findUnique({ where: { tokenHash } });

    if (!record) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Unknown refresh_token' });
    }
    if (record.expiresAt < new Date()) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token expired' });
    }
    if (record.rotatedAt) {
      // Reuse of a rotated refresh token — treat as a possible breach and
      // invalidate the whole client/user grant per RFC 6749 §10.4.
      this.logger.warn(`Refresh-token replay detected for user=${record.userId} client=${record.oauthClientId}`);
      if (record.oauthClientId) {
        await this.prisma.client.refreshToken.updateMany({
          where: { userId: record.userId, oauthClientId: record.oauthClientId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token already used' });
    }
    if (record.revokedAt) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token revoked' });
    }
    if (record.sessionId) {
      const revokedSession = await this.prisma.client.refreshToken.findFirst({
        where: { userId: record.userId, sessionId: record.sessionId, revokedAt: { not: null } },
        select: { id: true },
      });
      if (revokedSession) {
        throw new BadRequestException({ error: 'invalid_grant', error_description: 'Session revoked' });
      }
    }
    if (record.oauthClientId !== params.client_id) {
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'client_id mismatch' });
    }

    // Atomic single-use rotation. Losing this race means another request already
    // rotated the token — treat as replay and revoke the whole grant (RFC 6749 §10.4).
    const rotated = await this.prisma.client.refreshToken.updateMany({
      where: { id: record.id, rotatedAt: null, revokedAt: null },
      data: { rotatedAt: new Date() },
    });
    if (rotated.count === 0) {
      this.logger.warn(`Refresh-token replay (race) for user=${record.userId} client=${record.oauthClientId}`);
      if (record.oauthClientId) {
        await this.prisma.client.refreshToken.updateMany({
          where: { userId: record.userId, oauthClientId: record.oauthClientId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      throw new BadRequestException({ error: 'invalid_grant', error_description: 'Refresh token already used' });
    }

    return this.issueTokenPair({
      userId: record.userId,
      tenantId: record.tenantId,
      clientId: record.oauthClientId ?? params.client_id,
      scopes: record.scopes,
      sessionId: record.sessionId ?? undefined,
    });
  }

  async revokeToken(params: { token: string; token_type_hint?: string }) {
    const tokenHash = sha256(params.token);
    const record = await this.prisma.client.refreshToken.findUnique({ where: { tokenHash } });
    if (record && !record.revokedAt) {
      await this.prisma.client.refreshToken.updateMany({
        where: record.sessionId
          ? { userId: record.userId, sessionId: record.sessionId, revokedAt: null }
          : { id: record.id },
        data: { revokedAt: new Date() },
      });
    }
    // RFC 7009: respond 200 even if the token was unknown — don't leak validity.
  }

  private async issueTokenPair(params: {
    userId: string;
    tenantId: string;
    clientId: string;
    scopes: string[];
    sessionId?: string;
  }): Promise<IssuedTokenPair> {
    const sessionId = params.sessionId ?? randomUUID();
    const personalTenant = await this.prisma.client.userTenantMembership.findFirst({
      where: { userId: params.userId, tenant: { isPersonal: true } },
      select: { tenantId: true },
    });
    const membership = await this.prisma.client.userTenantMembership.findFirst({
      where: { userId: params.userId, tenantId: params.tenantId },
      select: { role: true },
    });
    if (!membership) {
      throw new ForbiddenException({ error: 'access_denied', error_description: 'User has no membership in tenant' });
    }

    const accessToken = jwt.sign(
      {
        sub: params.userId,
        tenant_id: params.tenantId,
        personal_tenant_id: personalTenant?.tenantId,
        client_id: params.clientId,
        session_id: sessionId,
        roles: [membership.role],
        scopes: params.scopes,
      },
      getJwtSecret(),
      { expiresIn: ACCESS_TOKEN_TTL, jwtid: randomUUID() },
    );

    const rawRefresh = base64UrlEncode(randomBytes(32));
    await this.prisma.client.refreshToken.create({
      data: {
        id: randomUUID(),
        userId: params.userId,
        tenantId: params.tenantId,
        sessionId,
        oauthClientId: params.clientId,
        scopes: params.scopes,
        tokenHash: sha256(rawRefresh),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      },
    });

    this.prisma.client.oAuthClient
      .update({ where: { id: params.clientId }, data: { lastUsedAt: new Date() } })
      .catch((error: unknown) => this.logger.warn(`Could not update OAuth client activity: ${String(error)}`));

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_EXPIRES_IN,
      refresh_token: rawRefresh,
      scope: params.scopes.join(' '),
    };
  }

  buildAuthorizationServerMetadata(issuer: string) {
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      scopes_supported: [...SUPPORTED_SCOPES],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      service_documentation: 'https://github.com/Paul-Taiwo/one_brain',
    };
  }

  async parseSessionFromCookie(cookieToken: string | undefined): Promise<{ userId: string; tenantId: string } | null> {
    if (!cookieToken) return null;
    try {
      const payload = jwt.verify(cookieToken, getJwtSecret()) as Record<string, unknown>;
      if (typeof payload.sub === 'string' && typeof payload.tenant_id === 'string') {
        if (typeof payload.session_id === 'string') {
          if (!(await isAccessSessionActive(this.prisma.client, payload.sub, payload.session_id))) return null;
        }
        const membership = await this.prisma.client.userTenantMembership.findUnique({
          where: { userId_tenantId: { userId: payload.sub, tenantId: payload.tenant_id } },
          select: { id: true },
        });
        if (!membership) return null;
        return { userId: payload.sub, tenantId: payload.tenant_id };
      }
      return null;
    } catch {
      return null;
    }
  }
}
