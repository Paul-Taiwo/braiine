import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { trialEndDate } from '@one-brain/billing';
import { createTenant } from '@one-brain/continuity-writes';
import { SessionDtoSchema, type SessionDto } from '@one-brain/contracts';
import { isAccessSessionActive as isDbAccessSessionActive } from '@one-brain/db';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { RedisService } from '../../infra/redis/redis.service.js';
import { encrypt } from '../../infra/crypto.js';
import { buildGoogleAuthUrl, exchangeGoogleCode, fetchGoogleProfile } from '../../infra/oauth/google.js';
import { buildGithubAuthUrl, exchangeGithubCode, fetchGithubProfile } from '../../infra/oauth/github.js';
import type { OAuthProfile, OAuthTokens } from '../../infra/oauth/types.js';
import { EmailService } from './email/email.service.js';
import type { SessionUserContext } from './types/auth-request-context.js';

type OAuthProvider = 'google' | 'github';

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET env var is required');
  return secret;
}

const DUMMY_HASH = '$2b$12$6vNNoFIaOkK15iD1XBi89OfsBNX0nJn4n/UP67nN6OAZQ9MKmylqK';

// In-memory login rate limiter: 5 failures per IP per 15 min → 429
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_FAILURES = 5;
const _loginFailures = new Map<string, { count: number; windowStart: number }>();
export const _resetLoginFailures = () => _loginFailures.clear();

// In-memory resend verification rate limiter: 3 per email per hour
const RESEND_WINDOW_MS = 60 * 60 * 1000;
const RESEND_MAX = 3;
const _resendAttempts = new Map<string, { count: number; windowStart: number }>();
export const _resetResendAttempts = () => _resendAttempts.clear();

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    // When present (production DI), login failure counters live in Redis so the
    // limiter holds across instances. Tests construct without it and fall back to
    // the in-memory maps above (reset via _resetLoginFailures).
    @Optional() private readonly redis?: RedisService,
  ) {}

  // Returns true if any key has reached the failure ceiling within the window.
  private async isLoginRateLimited(keys: string[], now: number): Promise<boolean> {
    if (this.redis) {
      const counts = await Promise.all(keys.map((k) => this.redis!.client.get(`login_fail:${k}`)));
      return counts.some((c) => Number(c ?? 0) >= RATE_MAX_FAILURES);
    }
    return keys.some((k) => {
      const bucket = _loginFailures.get(k);
      return !!bucket && now - bucket.windowStart < RATE_WINDOW_MS && bucket.count >= RATE_MAX_FAILURES;
    });
  }

  private async recordLoginFailure(keys: string[], now: number): Promise<void> {
    if (this.redis) {
      await Promise.all(keys.map(async (k) => {
        const n = await this.redis!.client.incr(`login_fail:${k}`);
        if (n === 1) await this.redis!.client.pexpire(`login_fail:${k}`, RATE_WINDOW_MS);
      }));
      return;
    }
    for (const k of keys) {
      const entry = _loginFailures.get(k);
      if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
        _loginFailures.set(k, { count: 1, windowStart: now });
      } else {
        entry.count += 1;
      }
    }
  }

  private async clearLoginFailures(keys: string[]): Promise<void> {
    if (this.redis) {
      await Promise.all(keys.map((k) => this.redis!.client.del(`login_fail:${k}`)));
      return;
    }
    for (const k of keys) _loginFailures.delete(k);
  }

  buildOauthStart(
    provider: OAuthProvider,
    redirectUri: string,
    flow?: string,
    mcpCallback?: string,
    returnTo?: string,
  ): { url: string; state: string } {
    const csrf = randomBytes(32).toString('hex');
    const statePayload = JSON.stringify({ csrf, flow: flow ?? 'web', mcpCallback, returnTo });
    const state = Buffer.from(statePayload).toString('base64url');
    const callbackUri = `${process.env.OAUTH_CALLBACK_BASE_URL ?? 'http://localhost:4010'}/auth/oauth/${provider}/callback`;
    const url = provider === 'google'
      ? buildGoogleAuthUrl(state, callbackUri)
      : buildGithubAuthUrl(state, callbackUri);
    return { url, state };
  }

  parseOauthState(state: string): { csrf: string; flow: string; mcpCallback?: string; returnTo?: string } {
    try {
      const decoded = JSON.parse(Buffer.from(state, 'base64url').toString());
      return {
        csrf: decoded.csrf,
        flow: decoded.flow ?? 'web',
        mcpCallback: decoded.mcpCallback,
        returnTo: decoded.returnTo,
      };
    } catch {
      return { csrf: state, flow: 'web' };
    }
  }

  async handleOauthCallback(provider: OAuthProvider, code: string): Promise<{ accessToken: string; refreshToken: string }> {
    const callbackUri = `${process.env.OAUTH_CALLBACK_BASE_URL ?? 'http://localhost:4010'}/auth/oauth/${provider}/callback`;

    let tokens: OAuthTokens;
    let profile: OAuthProfile;
    if (provider === 'google') {
      tokens = await exchangeGoogleCode(code, callbackUri);
      profile = await fetchGoogleProfile(tokens.accessToken);
    } else {
      tokens = await exchangeGithubCode(code, callbackUri);
      profile = await fetchGithubProfile(tokens.accessToken);
    }

    const { userId, tenantId } = await this.resolveAccount(profile, tokens);
    return this._issueTokenPair(userId, tenantId);
  }

  private async resolveAccount(
    profile: OAuthProfile,
    tokens: OAuthTokens,
  ): Promise<{ userId: string; tenantId: string; roles: string[] }> {
    // 1. Look up existing OAuthAccount
    const existing = await this.prisma.client.oAuthAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider: profile.provider,
          providerAccountId: profile.providerAccountId,
        },
      },
      include: {
        user: {
          include: {
            tenantMemberships: { take: 1, orderBy: { createdAt: 'asc' } },
          },
        },
      },
    });

    if (existing) {
      let membership = existing.user.tenantMemberships[0];
      if (!membership) {
        const tenantId = randomUUID();
        const displayName = existing.user.name ?? existing.user.email.split('@')[0];
        await this.prisma.client.$transaction(async (tx) => {
          await createTenant(tx, { id: tenantId, name: `${displayName}'s workspace`, isPersonal: true, trialEndsAt: trialEndDate() });
          await tx.userTenantMembership.create({ data: { userId: existing.user.id, tenantId, role: 'owner' } });
        });
        membership = { tenantId, role: 'owner' } as typeof membership;
      }
      return {
        userId: existing.user.id,
        tenantId: membership.tenantId,
        roles: [membership.role],
      };
    }

    // 2. Check if user exists by email
    const existingUser = await this.prisma.client.user.findUnique({
      where: { email: profile.email },
      include: {
        tenantMemberships: { take: 1, orderBy: { createdAt: 'asc' } },
      },
    });

    if (existingUser) {
      // Never auto-link an OAuth identity to a pre-existing account unless the
      // provider verified the email — otherwise a forged unverified email would
      // grant access to someone else's account.
      if (!profile.emailVerified) {
        throw new Error("Cannot link an unverified OAuth email to an existing account");
      }
      // Link new provider to existing user; mark email verified if not already
      await this.prisma.client.$transaction(async (tx) => {
        await tx.oAuthAccount.create({
          data: {
            userId: existingUser.id,
            provider: profile.provider,
            providerAccountId: profile.providerAccountId,
            accessTokenEnc: tokens.accessToken ? encrypt(tokens.accessToken) : null,
            refreshTokenEnc: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
          },
        });
        if (!existingUser.emailVerifiedAt) {
          await tx.user.update({ where: { id: existingUser.id }, data: { emailVerifiedAt: new Date() } });
        }
      });
      const membership = existingUser.tenantMemberships[0];
      if (!membership) throw new Error('User has no tenant membership');
      return {
        userId: existingUser.id,
        tenantId: membership.tenantId,
        roles: [membership.role],
      };
    }

    // 3. Create new user + tenant + membership
    const userId = randomUUID();
    const tenantId = randomUUID();

    await this.prisma.client.$transaction(async (tx) => {
      await createTenant(tx, {
        id: tenantId,
        name: `${profile.name ?? profile.email.split('@')[0]}'s workspace`,
        isPersonal: true,
        trialEndsAt: trialEndDate(),
      });

      await tx.user.create({
        data: {
          id: userId,
          email: profile.email,
          name: profile.name,
          avatarUrl: profile.avatarUrl,
          emailVerifiedAt: new Date(), // OAuth providers verify email
        },
      });

      await tx.oAuthAccount.create({
        data: {
          userId,
          provider: profile.provider,
          providerAccountId: profile.providerAccountId,
          accessTokenEnc: tokens.accessToken ? encrypt(tokens.accessToken) : null,
          refreshTokenEnc: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        },
      });

      await tx.userTenantMembership.create({
        data: { userId, tenantId, role: 'owner' },
      });
    });

    return { userId, tenantId, roles: ['owner'] };
  }

  parseSessionUser(token: string | undefined): SessionUserContext | null {
    if (!token) return null;
    try {
      const decoded = jwt.verify(token, getJwtSecret()) as Record<string, unknown>;
      return {
        id: decoded.sub as string,
        email: '',
        tenantId: decoded.tenant_id as string,
        personalTenantId: (decoded.personal_tenant_id as string) ?? undefined,
        roles: decoded.roles as string[],
        scopes: decoded.scopes as string[],
        exp: decoded.exp as number,
        iat: decoded.iat as number,
        jti: decoded.jti as string,
        sessionId: typeof decoded.session_id === 'string' ? decoded.session_id : undefined,
      };
    } catch {
      return null;
    }
  }

  async buildSession(sessionUser: SessionUserContext | null): Promise<SessionDto> {
    const unauthenticated = () => SessionDtoSchema.parse({
        authenticated: false,
        user: null,
        tenant: null,
        subscription: null,
        usage: null,
        issuedAt: null,
        expiresAt: null,
      });
    if (!sessionUser) return unauthenticated();
    if (!(await this.isAccessSessionActive(sessionUser))) return unauthenticated();

    const [user, membership, personalMembership, tenant, subscription, usageRecord] = await Promise.all([
      this.prisma.client.user.findUnique({
        where: { id: sessionUser.id },
        select: { id: true, email: true, name: true, avatarUrl: true },
      }),
      this.prisma.client.userTenantMembership.findUnique({
        where: { userId_tenantId: { userId: sessionUser.id, tenantId: sessionUser.tenantId } },
        select: { role: true },
      }),
      this.prisma.client.userTenantMembership.findFirst({
        where: { userId: sessionUser.id, tenant: { isPersonal: true } },
        select: { tenantId: true },
      }),
      this.prisma.client.tenant.findUnique({
        where: { id: sessionUser.tenantId },
        select: { id: true, name: true, plan: true },
      }),
      this.prisma.client.subscription.findUnique({
        where: { tenantId: sessionUser.tenantId },
        select: { status: true, currentPeriodEnd: true },
      }),
      this.prisma.client.usageRecord.findFirst({
        where: {
          tenantId: sessionUser.tenantId,
          periodStart: { lte: new Date() },
          periodEnd: { gte: new Date() },
        },
        select: { operationCount: true },
      }),
    ]);
    if (!user || !membership) return unauthenticated();

    return SessionDtoSchema.parse({
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl,
        roles: [membership.role],
      },
      tenant: {
        id: sessionUser.tenantId,
        name: tenant?.name ?? null,
        plan: tenant?.plan ?? null,
      },
      subscription: subscription ? {
        status: subscription.status,
        currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
      } : null,
      usage: {
        current: usageRecord?.operationCount ?? 0,
        limit: subscription ? null : 500,
      },
      personalTenantId: personalMembership?.tenantId ?? null,
      issuedAt: new Date(sessionUser.iat * 1000).toISOString(),
      expiresAt: new Date(sessionUser.exp * 1000).toISOString(),
    });
  }

  // ── Email / password auth ─────────────────────────────────────────

  async register(email: string, password: string, name?: string): Promise<{ userId: string }> {
    this.validatePasswordStrength(password);

    const existing = await this.prisma.client.user.findUnique({ where: { email } });
    if (existing) {
      const hasOAuth = await this.prisma.client.oAuthAccount.findFirst({ where: { userId: existing.id } });
      throw new ConflictException({
        code: 'EMAIL_EXISTS',
        message: 'An account with this email already exists.',
        hint: hasOAuth ? `Try signing in with ${hasOAuth.provider}` : 'Try signing in with your password',
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = randomUUID();
    const tenantId = randomUUID();

    await this.prisma.client.$transaction(async (tx) => {
      await createTenant(tx,
        { id: tenantId, name: `${name ?? email.split('@')[0]}'s workspace`, isPersonal: true, trialEndsAt: trialEndDate() });
      await tx.user.create({
        data: { id: userId, email, name: name ?? null },
      });
      await tx.userTenantMembership.create({
        data: { userId, tenantId, role: 'owner' },
      });
      await tx.userPassword.create({
        data: { userId, passwordHash },
      });
    });

    await this._createAndSendVerificationToken(userId, email, name ?? email.split('@')[0]);
    return { userId };
  }

  async verifyEmail(token: string): Promise<{ accessToken: string; refreshToken: string }> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const record = await this.prisma.client.emailVerificationToken.findUnique({ where: { tokenHash } });

    if (!record) throw new BadRequestException('Invalid or expired verification link');
    if (record.expiresAt < new Date()) throw new BadRequestException('Invalid or expired verification link');
    if (record.usedAt) throw new BadRequestException('Invalid or expired verification link');

    await this.prisma.client.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: new Date() },
      });
      await tx.emailVerificationToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      });
    });

    const user = await this.prisma.client.user.findUniqueOrThrow({
      where: { id: record.userId },
      include: { tenantMemberships: { take: 1, orderBy: { createdAt: 'asc' } } },
    });
    const membership = user.tenantMemberships[0];
    if (!membership) throw new BadRequestException('Account has no tenant');

    this.emailService.sendWelcome(user.email, user.name ?? user.email.split('@')[0]).catch((err) => {
      this.logger.error('Failed to send welcome email', err);
    });

    return this._issueTokenPair(user.id, membership.tenantId);
  }

  async resendVerification(email: string): Promise<void> {
    const now = Date.now();
    const bucket = _resendAttempts.get(email);
    if (bucket && now - bucket.windowStart < RESEND_WINDOW_MS && bucket.count >= RESEND_MAX) {
      return; // silently no-op — no enumeration
    }
    if (!bucket || now - bucket.windowStart >= RESEND_WINDOW_MS) {
      _resendAttempts.set(email, { count: 1, windowStart: now });
    } else {
      bucket.count += 1;
    }

    const user = await this.prisma.client.user.findUnique({ where: { email } });
    if (!user || user.emailVerifiedAt) return;
    await this._createAndSendVerificationToken(user.id, user.email, user.name ?? user.email.split('@')[0]);
  }

  private async _createAndSendVerificationToken(userId: string, email: string, name: string): Promise<void> {
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await this.prisma.client.emailVerificationToken.create({
      data: { id: randomUUID(), userId, tokenHash, expiresAt },
    });

    const baseUrl = process.env.EMAIL_BASE_URL ?? 'http://localhost:3000';
    const verifyUrl = `${baseUrl}/verify-email?token=${rawToken}`;

    this.emailService.sendVerificationEmail(email, name, verifyUrl).catch((err) => {
      this.logger.error('Failed to send verification email', err);
    });
  }

  async login(email: string, password: string, ip = 'unknown', preferredTenantId?: string): Promise<{ accessToken: string; refreshToken: string }> {
    // Rate limit on both the IP and the targeted email. The email bucket is the
    // real protection: X-Forwarded-For is client-controlled and trivially rotated,
    // so per-IP alone can be bypassed, but per-account cannot.
    const now = Date.now();
    const keys = [`ip:${ip}`, `email:${email.toLowerCase()}`];
    if (await this.isLoginRateLimited(keys, now)) {
      throw new HttpException('Too many failed attempts', 429);
    }

    const user = await this.prisma.client.user.findUnique({
      where: { email },
      include: {
        passwordCredential: true,
        tenantMemberships: { take: 1, orderBy: { createdAt: 'asc' } },
      },
    });

    const hashToCompare = user?.passwordCredential?.passwordHash ?? DUMMY_HASH;
    const valid = await bcrypt.compare(password, hashToCompare);

    if (!valid || !user || !user.passwordCredential) {
      await this.recordLoginFailure(keys, now);
      throw new UnauthorizedException('Invalid email or password');
    }

    await this.clearLoginFailures(keys);

    if (!user.emailVerifiedAt) {
      throw new ForbiddenException({
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email before logging in',
      });
    }

    let membership = user.tenantMemberships[0];
    if (!membership) {
      const tenantId = randomUUID();
      const displayName = user.name ?? user.email.split('@')[0];
      await this.prisma.client.$transaction(async (tx) => {
        await createTenant(tx, { id: tenantId, name: `${displayName}'s workspace`, isPersonal: true });
        await tx.userTenantMembership.create({ data: { userId: user.id, tenantId, role: 'owner' } });
      });
      membership = { tenantId, role: 'owner' } as typeof membership;
    }

    if (preferredTenantId) {
      const preferred = await this.prisma.client.userTenantMembership.findUnique({
        where: { userId_tenantId: { userId: user.id, tenantId: preferredTenantId } },
      });
      if (preferred) membership = preferred as typeof membership;
    }

    return this._issueTokenPair(user.id, membership.tenantId);
  }

  async addPassword(userId: string, newPassword: string): Promise<void> {
    const existing = await this.prisma.client.userPassword.findUnique({ where: { userId } });
    if (existing) {
      throw new ConflictException({
        code: 'PASSWORD_ALREADY_SET',
        message: 'A password is already set on this account.',
        hint: 'Use /auth/password/change to update it',
      });
    }
    this.validatePasswordStrength(newPassword);
    const passwordHash = await bcrypt.hash(newPassword, 12);
    await this.prisma.client.userPassword.create({ data: { userId, passwordHash } });
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const record = await this.prisma.client.userPassword.findUnique({ where: { userId } });
    if (!record) throw new UnauthorizedException('No password credential');

    const valid = await bcrypt.compare(currentPassword, record.passwordHash);
    if (!valid) throw new UnauthorizedException('Current password is incorrect');

    this.validatePasswordStrength(newPassword);

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.userPassword.update({ where: { userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    const user = await this.prisma.client.user.findUnique({ where: { id: userId } });
    if (user) {
      this.emailService.sendPasswordChanged(user.email, user.name ?? user.email.split('@')[0]).catch((err) => {
        this.logger.error('Failed to send password-changed email', err);
      });
    }
  }

  async forgotPassword(email: string): Promise<{ ok: true }> {
    const user = await this.prisma.client.user.findUnique({ where: { email } });
    if (user) {
      const rawToken = randomBytes(32).toString('hex');
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');

      await this.prisma.client.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
        },
      });

      const resetUrl = `${process.env.EMAIL_BASE_URL ?? 'http://localhost:3000'}/reset-password?token=${rawToken}`;
      this.emailService.sendPasswordReset(email, user.name ?? email.split('@')[0], resetUrl).catch((err) => {
        this.logger.error('Failed to send password-reset email', err);
      });
    }

    return { ok: true };
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const record = await this.prisma.client.passwordResetToken.findUnique({ where: { tokenHash } });
    if (!record) throw new BadRequestException('Invalid or expired reset token');
    if (record.expiresAt < new Date()) throw new BadRequestException('Invalid or expired reset token');
    if (record.usedAt) throw new BadRequestException('Invalid or expired reset token');

    this.validatePasswordStrength(newPassword);

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await this.prisma.client.$transaction(async (tx) => {
      await tx.userPassword.upsert({
        where: { userId: record.userId },
        update: { passwordHash },
        create: { userId: record.userId, passwordHash },
      });
      await tx.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      });
      // A reset invalidates every existing session; an attacker holding a stolen
      // refresh token must not retain access after the user recovers the account.
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
  }

  // ── Invite acceptance ────────────────────────────────────────────

  async acceptInvite(token: string, password?: string, name?: string): Promise<{ accessToken: string; refreshToken: string }> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const invite = await this.prisma.client.tenantInvite.findUnique({ where: { tokenHash } });

    if (!invite) throw new BadRequestException('Invalid or expired invite');
    if (invite.expiresAt < new Date()) throw new BadRequestException('Invalid or expired invite');
    if (invite.acceptedAt) throw new BadRequestException('Invite already accepted');

    const existingUser = await this.prisma.client.user.findUnique({
      where: { email: invite.email },
      include: { tenantMemberships: true },
    });

    let userId: string;

    if (existingUser) {
      // Auto-join existing user to tenant
      const alreadyMember = existingUser.tenantMemberships.some((m) => m.tenantId === invite.tenantId);
      if (alreadyMember) throw new ConflictException('Already a member');

      await this.prisma.client.$transaction(async (tx) => {
        await tx.userTenantMembership.create({
          data: { userId: existingUser.id, tenantId: invite.tenantId, role: invite.role },
        });
        await tx.tenantInvite.update({ where: { id: invite.id }, data: { acceptedAt: new Date() } });
      });
      userId = existingUser.id;
    } else {
      // New user — requires password
      if (!password) throw new BadRequestException('Password is required for new accounts');
      this.validatePasswordStrength(password);

      userId = randomUUID();
      const personalTenantId = randomUUID();
      const passwordHash = await bcrypt.hash(password, 12);

      await this.prisma.client.$transaction(async (tx) => {
        // Create user
        await tx.user.create({
          data: { id: userId, email: invite.email, name: name ?? null, emailVerifiedAt: new Date() },
        });
        await tx.userPassword.create({ data: { userId, passwordHash } });

        // Create personal tenant (user's own workspace for personal knowledge)
        await createTenant(tx, { id: personalTenantId, name: `${name ?? invite.email.split('@')[0]}'s workspace`,
          isPersonal: true, trialEndsAt: trialEndDate() });
        await tx.userTenantMembership.create({
          data: { userId, tenantId: personalTenantId, role: 'owner' },
        });

        // Join the invited workspace
        await tx.userTenantMembership.create({
          data: { userId, tenantId: invite.tenantId, role: invite.role },
        });
        await tx.tenantInvite.update({ where: { id: invite.id }, data: { acceptedAt: new Date() } });
      });
    }

    return this._issueTokenPair(userId, invite.tenantId);
  }

  // ── Token pair (access + refresh) ─────────────────────────────────

  async _issueTokenPair(userId: string, tenantId: string, sessionId: string = randomUUID()): Promise<{ accessToken: string; refreshToken: string }> {
    const rawRefresh = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawRefresh).digest('hex');

    const [membership, personalTenant] = await Promise.all([
      this.prisma.client.userTenantMembership.findUnique({
        where: { userId_tenantId: { userId, tenantId } },
        select: { role: true },
      }),
      this.prisma.client.userTenantMembership.findFirst({
        where: { userId, tenant: { isPersonal: true } },
        select: { tenantId: true },
      }),
    ]);
    if (!membership) throw new UnauthorizedException('NO_WORKSPACE_ACCESS');
    if (await this.isSessionFamilyRevoked(userId, sessionId)) {
      throw new UnauthorizedException('SESSION_REVOKED');
    }
    const personalTenantId = personalTenant?.tenantId;

    await this.prisma.client.refreshToken.create({
      data: {
        id: randomUUID(),
        userId,
        tenantId,
        sessionId,
        tokenHash,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    const accessToken = jwt.sign(
      {
        sub: userId,
        tenant_id: tenantId,
        personal_tenant_id: personalTenantId,
        session_id: sessionId,
        roles: [membership.role],
        scopes: ['brain.read', 'brain.write'],
      },
      getJwtSecret(),
      { expiresIn: '15m', jwtid: randomUUID() },
    );

    return { accessToken, refreshToken: rawRefresh };
  }

  async refreshAccessToken(rawRefreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
    const tokenHash = createHash('sha256').update(rawRefreshToken).digest('hex');
    // Web sessions only accept first-party tokens (oauthClientId: null); OAuth-issued
    // tokens are rotated on their own path with breach-revocation semantics.
    const record = await this.prisma.client.refreshToken.findUnique({ where: { tokenHash } });

    if (!record || record.oauthClientId !== null) throw new UnauthorizedException('Invalid refresh token');
    if (record.expiresAt < new Date()) throw new UnauthorizedException('Refresh token expired');
    if (record.revokedAt) throw new UnauthorizedException('Refresh token revoked');
    if (record.sessionId && await this.isSessionFamilyRevoked(record.userId, record.sessionId)) {
      throw new UnauthorizedException('SESSION_REVOKED');
    }

    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: record.userId, tenantId: record.tenantId } },
      select: { role: true },
    });
    if (!membership) throw new UnauthorizedException('NO_WORKSPACE_ACCESS');

    // Atomic single-use rotation: exactly one concurrent caller can flip rotatedAt.
    const rotated = await this.prisma.client.refreshToken.updateMany({
      where: { id: record.id, rotatedAt: null, revokedAt: null },
      data: { rotatedAt: new Date() },
    });
    if (rotated.count === 0) throw new UnauthorizedException('Refresh token already used');

    return this._issueTokenPair(record.userId, record.tenantId, record.sessionId ?? undefined);
  }

  async isAccessSessionActive(sessionUser: SessionUserContext): Promise<boolean> {
    if (!sessionUser.sessionId) return true;
    return isDbAccessSessionActive(this.prisma.client, sessionUser.id, sessionUser.sessionId);
  }

  private async isSessionFamilyRevoked(userId: string, sessionId: string): Promise<boolean> {
    const revoked = await this.prisma.client.refreshToken.findFirst({
      where: {
        userId,
        sessionId,
        revokedAt: { not: null },
      },
      select: { id: true },
    });
    return revoked !== null;
  }

  async revokeAccessSession(accessToken: string | undefined): Promise<void> {
    const sessionUser = this.parseSessionUser(accessToken);
    if (!sessionUser?.sessionId) return;
    await this.prisma.client.refreshToken.updateMany({
      where: { userId: sessionUser.id, sessionId: sessionUser.sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeRefreshToken(rawRefreshToken: string): Promise<void> {
    const tokenHash = createHash('sha256').update(rawRefreshToken).digest('hex');
    const record = await this.prisma.client.refreshToken.findUnique({ where: { tokenHash } });
    if (!record) return;
    await this.prisma.client.refreshToken.updateMany({
      where: record.sessionId
        ? { userId: record.userId, sessionId: record.sessionId, revokedAt: null }
        : { id: record.id },
      data: { revokedAt: new Date() },
    });
  }

  async listUserWorkspaces(userId: string) {
    const memberships = await this.prisma.client.userTenantMembership.findMany({
      where: { userId },
      include: { tenant: { select: { id: true, name: true, plan: true, isPersonal: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return memberships
      .map((m) => ({
        id: m.tenant.id,
        name: m.tenant.name,
        role: m.role,
        plan: m.tenant.plan,
        isPersonal: m.tenant.isPersonal,
      }))
      .sort((a, b) => (a.isPersonal === b.isPersonal ? 0 : a.isPersonal ? -1 : 1));
  }

  async switchTenant(userId: string, targetTenantId: string): Promise<{ accessToken: string; refreshToken: string }> {
    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId, tenantId: targetTenantId } },
    });
    if (!membership) throw new ForbiddenException('NO_WORKSPACE_ACCESS');
    return this._issueTokenPair(userId, targetTenantId);
  }

  private validatePasswordStrength(password: string): void {
    if (password.length < 8) throw new UnprocessableEntityException('WEAK_PASSWORD');
    if (!/[^a-zA-Z]/.test(password)) throw new UnprocessableEntityException('WEAK_PASSWORD');
  }
}
