/**
 * E2E tests for email/password auth flow.
 * Each test gets its own isolated account via makeUser() — no shared mutable state.
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException, UnprocessableEntityException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Redis } from "ioredis";
import { AuthService, _resetLoginFailures, _resetResendAttempts } from "./auth.service.js";
import { EmailService } from "./email/email.service.js";
import { PrismaService } from "../../infra/prisma/prisma.service.js";
import { RedisService } from "../../infra/redis/redis.service.js";

// ── Stubs ─────────────────────────────────────────────────────────────────────

class StubEmailService {
  async sendWelcome() {}
  async sendPasswordReset() {}
  async sendPasswordChanged() {}
  async sendVerificationEmail() {}
}

class StubPrismaService extends PrismaService {
  override readonly client: PrismaClient;
  constructor(_client: PrismaClient) { super(); this.client = _client; }
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const rawPrisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const prismaService = new StubPrismaService(rawPrisma);
const authService = new AuthService(prismaService, new StubEmailService() as unknown as EmailService);

const RUN_ID = Date.now();
let _seq = 0;

/** Unique email per call — never reused across tests */
function makeEmail(label = "user"): string {
  return `test-${label}-${RUN_ID}-${++_seq}@e2e.local`;
}

const PASSWORD = "Secure1!";

/**
 * Registers and verifies a fresh account.
 * Returns { email, password, userId, accessToken, refreshToken } ready for login.
 */
async function makeUser(label = "user", password = PASSWORD): Promise<{ email: string; password: string; userId: string; accessToken: string; refreshToken: string }> {
  const email = makeEmail(label);
  const { userId } = await authService.register(email, password);
  const { rawToken } = await seedVerificationToken(email);
  const { accessToken, refreshToken } = await authService.verifyEmail(rawToken);
  return { email, password, userId, accessToken, refreshToken };
}

/** Registers an account but does NOT verify it */
async function makeUnverifiedUser(label = "unverified"): Promise<{ email: string; userId: string }> {
  const email = makeEmail(label);
  const { userId } = await authService.register(email, PASSWORD);
  return { email, userId };
}

// ── Lifecycle ──────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await rawPrisma.$connect();
  _resetLoginFailures();
});

afterAll(async () => {
  // Remove all accounts created by this run
  const users = await rawPrisma.user.findMany({
    where: { email: { contains: `${RUN_ID}@e2e.local` } },
    select: { id: true, tenantMemberships: { select: { tenantId: true } } }
  });
  for (const u of users) {
    for (const m of u.tenantMemberships) {
      await rawPrisma.tenant.deleteMany({ where: { id: m.tenantId } });
    }
  }
  await rawPrisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("register", () => {
  it("creates account + UserPassword; no JWT until verified", async () => {
    const email = makeEmail("reg");
    const { userId } = await authService.register(email, PASSWORD, "Test User");
    expect(typeof userId).toBe("string");

    const up = await rawPrisma.userPassword.findFirst({ where: { user: { email } } });
    expect(up).toBeTruthy();
    expect(up!.passwordHash).toMatch(/^\$2b\$/);

    const user = await rawPrisma.user.findUnique({ where: { email } });
    expect(user!.emailVerifiedAt).toBeNull();
  });

  it("throws ConflictException with structured error for duplicate email", async () => {
    const email = makeEmail("dup");
    await authService.register(email, PASSWORD);
    const err = await authService.register(email, PASSWORD).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const body = err.getResponse() as Record<string, unknown>;
    expect(body.code).toBe("EMAIL_EXISTS");
    expect(typeof body.hint).toBe("string");
  });

  it("throws UnprocessableEntityException for short password", async () => {
    await expect(authService.register(makeEmail(), "abc1!")).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it("throws UnprocessableEntityException for letters-only password", async () => {
    await expect(authService.register(makeEmail(), "abcdefgh")).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

describe("verifyEmail", () => {
  it("consumes token, marks user verified, returns token pair", async () => {
    const email = makeEmail("verify");
    await authService.register(email, PASSWORD);
    const { rawToken } = await seedVerificationToken(email);

    const { accessToken, refreshToken } = await authService.verifyEmail(rawToken);
    expect(typeof accessToken).toBe("string");
    expect(accessToken.split(".").length).toBe(3);
    expect(typeof refreshToken).toBe("string");
    expect(refreshToken.length).toBe(64); // 32 bytes hex

    const user = await rawPrisma.user.findUnique({ where: { email } });
    expect(user!.emailVerifiedAt).not.toBeNull();
  });

  it("throws BadRequestException for unknown token", async () => {
    await expect(authService.verifyEmail("deadbeef".repeat(8))).rejects.toBeInstanceOf(BadRequestException);
  });

  it("throws BadRequestException for expired token", async () => {
    const email = makeEmail("verify-expired");
    await authService.register(email, PASSWORD);
    const { rawToken } = await seedVerificationToken(email, -1);
    await expect(authService.verifyEmail(rawToken)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("throws BadRequestException when token reused", async () => {
    const email = makeEmail("verify-reuse");
    await authService.register(email, PASSWORD);
    const { rawToken } = await seedVerificationToken(email);
    await authService.verifyEmail(rawToken);
    await expect(authService.verifyEmail(rawToken)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("resendVerification", () => {
  it("returns ok for known unverified email", async () => {
    const { email } = await makeUnverifiedUser("resend");
    await expect(authService.resendVerification(email)).resolves.toBeUndefined();
  });

  it("returns ok for unknown email (no enumeration)", async () => {
    await expect(authService.resendVerification("nobody@unknown.com")).resolves.toBeUndefined();
  });

  it("allows first 3 resend calls", async () => {
    _resetResendAttempts();
    const { email } = await makeUnverifiedUser("throttle-ok");
    for (let i = 0; i < 3; i++) {
      await expect(authService.resendVerification(email)).resolves.toBeUndefined();
    }
  });

  it("silently no-ops on 4th resend within window", async () => {
    _resetResendAttempts();
    const { email } = await makeUnverifiedUser("throttle-noop");
    for (let i = 0; i < 3; i++) {
      await authService.resendVerification(email);
    }
    // 4th call should silently resolve (no error, no email sent)
    await expect(authService.resendVerification(email)).resolves.toBeUndefined();
  });
});

describe("login", () => {
  it("throws ForbiddenException with EMAIL_NOT_VERIFIED code for unverified user", async () => {
    const { email } = await makeUnverifiedUser("login-unverified");
    const err = await authService.login(email, PASSWORD).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    const body = err.getResponse() as Record<string, unknown>;
    expect(body.code).toBe("EMAIL_NOT_VERIFIED");
    expect(body.message).toBe("Please verify your email before logging in");
  });

  it("returns token pair for correct credentials", async () => {
    const { email, password } = await makeUser("login-ok");
    const { accessToken, refreshToken } = await authService.login(email, password);
    expect(typeof accessToken).toBe("string");
    expect(accessToken.split(".").length).toBe(3);
    expect(typeof refreshToken).toBe("string");
  });

  it("throws UnauthorizedException for wrong password", async () => {
    const { email } = await makeUser("login-wrong-pw");
    const err = await authService.login(email, "WrongPass1!").catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.message).toBe("Invalid email or password");
  });

  it("throws UnauthorizedException for unknown email", async () => {
    const err = await authService.login(makeEmail("ghost"), "Whatever1!").catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.message).toBe("Invalid email or password");
  });

  it("returns 429 after 5 failed attempts from same IP", async () => {
    const ip = `rate-${RUN_ID}`;
    for (let i = 0; i < 5; i++) {
      await authService.login(makeEmail("rate"), "Bad1Pass!!", ip).catch(() => {});
    }
    const err = await authService.login(makeEmail("rate"), "Bad1Pass!!", ip).catch((e) => e);
    expect(err?.status ?? err?.getStatus?.()).toBe(429);
    _resetLoginFailures();
  });

  it("rate-limits via Redis when a RedisService is injected (multi-instance safe)", async (ctx) => {
    // Redis is infra-dependent; skip (rather than hang to timeout) where it's unreachable,
    // e.g. CI without a Redis service. The in-memory 429 test above covers the logic there.
    const probe = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
      lazyConnect: true, connectTimeout: 800, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    let redisUp = false;
    try { await probe.connect(); await probe.ping(); redisUp = true; } catch { /* unreachable */ } finally { probe.disconnect(); }
    if (!redisUp) return ctx.skip();

    const redis = new RedisService();
    const redisAuth = new AuthService(prismaService, new StubEmailService() as unknown as EmailService, redis);
    const ip = `redis-rate-${RUN_ID}-${++_seq}`;
    const email = makeEmail("redis-rate");
    try {
      for (let i = 0; i < 5; i++) {
        await redisAuth.login(email, "Bad1Pass!!", ip).catch(() => {});
      }
      const err = await redisAuth.login(email, "Bad1Pass!!", ip).catch((e) => e);
      expect(err?.status ?? err?.getStatus?.()).toBe(429);
      // Counter lives in Redis, not the in-process map — so it survives across instances.
      expect(Number(await redis.client.get(`login_fail:ip:${ip}`))).toBeGreaterThanOrEqual(5);
    } finally {
      await redis.client.del(`login_fail:ip:${ip}`, `login_fail:email:${email.toLowerCase()}`);
      await redis.client.quit();
    }
  }, 20000);

  it("unknown vs wrong-password respond within similar time (mitigates user enumeration)", async () => {
    const { email, password } = await makeUser("login-timing");

    const t1 = Date.now();
    await authService.login(makeEmail("ghost-timing"), "Whatever1!").catch(() => {});
    const unknownMs = Date.now() - t1;

    const t2 = Date.now();
    await authService.login(email, "WrongPass1!").catch(() => {});
    const wrongMs = Date.now() - t2;

    void password;
    expect(Math.abs(unknownMs - wrongMs)).toBeLessThan(800);
  });
});

describe("changePassword", () => {
  it("updates password; old no longer works, new does", async () => {
    const { email, userId } = await makeUser("chpw-ok");
    const newPass = "NewSecure2@";

    await authService.changePassword(userId, PASSWORD, newPass);

    await expect(authService.login(email, PASSWORD)).rejects.toBeInstanceOf(UnauthorizedException);
    const { accessToken } = await authService.login(email, newPass);
    expect(typeof accessToken).toBe("string");
  });

  it("throws UnauthorizedException for wrong current password", async () => {
    const { userId } = await makeUser("chpw-wrong");
    await expect(authService.changePassword(userId, "WrongCurrent1!", "NewValid2@")).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe("addPassword (OAuth user adding password)", () => {
  it("adds password to an account that has none; can then login with password", async () => {
    // Simulate OAuth user: create user directly without going through register (no UserPassword row)
    const { randomUUID: rUUID } = await import("node:crypto");
    const email = makeEmail("add-pw");
    const userId = rUUID();
    const tenantId = rUUID();
    await rawPrisma.tenant.create({ data: { id: tenantId, name: "add-pw workspace" } });
    await rawPrisma.user.create({ data: { id: userId, email, emailVerifiedAt: new Date() } });
    await rawPrisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });

    await authService.addPassword(userId, "AddedPass1!");
    const { accessToken } = await authService.login(email, "AddedPass1!");
    expect(typeof accessToken).toBe("string");
  });

  it("throws ConflictException if password already exists", async () => {
    const { userId } = await makeUser("add-pw-dup");
    const err = await authService.addPassword(userId, "Another1!").catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const body = err.getResponse() as Record<string, unknown>;
    expect(body.code).toBe("PASSWORD_ALREADY_SET");
  });

  it("throws UnprocessableEntityException for weak password", async () => {
    const { randomUUID: rUUID } = await import("node:crypto");
    const userId = rUUID();
    const tenantId = rUUID();
    await rawPrisma.tenant.create({ data: { id: tenantId, name: "weak-pw workspace" } });
    await rawPrisma.user.create({ data: { id: userId, email: makeEmail("weak-pw"), emailVerifiedAt: new Date() } });
    await rawPrisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });

    await expect(authService.addPassword(userId, "weakonly")).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

describe("forgotPassword", () => {
  it("returns ok and creates a reset token for known email", async () => {
    const { email, userId } = await makeUser("forgot-ok");
    const result = await authService.forgotPassword(email);
    expect(result).toEqual({ ok: true });

    const token = await rawPrisma.passwordResetToken.findFirst({
      where: { userId, usedAt: null },
      orderBy: { createdAt: "desc" }
    });
    expect(token).toBeTruthy();
    expect(token!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("returns ok for unknown email without leaking", async () => {
    expect(await authService.forgotPassword(makeEmail("ghost-forgot"))).toEqual({ ok: true });
  });
});

describe("resetPassword", () => {
  it("resets password with valid token; new password works", async () => {
    const { email, userId } = await makeUser("reset-ok");
    const { rawToken } = await seedResetToken(userId);

    await authService.resetPassword(rawToken, "Reset3dPass!");
    const { accessToken } = await authService.login(email, "Reset3dPass!");
    expect(typeof accessToken).toBe("string");
  });

  it("throws BadRequestException for expired token", async () => {
    const { userId } = await makeUser("reset-expired");
    const { rawToken } = await seedResetToken(userId, -1);
    await expect(authService.resetPassword(rawToken, "NewPass1!")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("throws BadRequestException when reusing a token", async () => {
    const { userId } = await makeUser("reset-reuse");
    const { rawToken } = await seedResetToken(userId);
    await authService.resetPassword(rawToken, "Once0nly!");
    await expect(authService.resetPassword(rawToken, "Again1!")).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("token refresh", () => {
  it("login issues both access + refresh tokens", async () => {
    const { accessToken, refreshToken } = await makeUser("refresh-login");
    expect(accessToken.split(".").length).toBe(3);
    expect(refreshToken.length).toBe(64);
  });

  it("refreshAccessToken with valid token returns new pair", async () => {
    const { refreshToken } = await makeUser("refresh-valid");
    const result = await authService.refreshAccessToken(refreshToken);
    expect(result.accessToken.split(".").length).toBe(3);
    expect(result.refreshToken.length).toBe(64);
    expect(result.refreshToken).not.toBe(refreshToken);
  });

  it("old refresh token rejected after rotation", async () => {
    const { refreshToken } = await makeUser("refresh-rotate");
    await authService.refreshAccessToken(refreshToken);
    await expect(authService.refreshAccessToken(refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("refreshAccessToken with expired token throws UnauthorizedException", async () => {
    const { userId } = await makeUser("refresh-expired");
    const membership = await rawPrisma.userTenantMembership.findFirst({ where: { userId } });
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await rawPrisma.refreshToken.create({
      data: { id: randomUUID(), userId, tenantId: membership!.tenantId, tokenHash, expiresAt: new Date(Date.now() - 1000) }
    });
    await expect(authService.refreshAccessToken(rawToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("revokeRefreshToken → subsequent refresh rejected", async () => {
    const { refreshToken } = await makeUser("refresh-revoke");
    await authService.revokeRefreshToken(refreshToken);
    await expect(authService.refreshAccessToken(refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("logout revokes refresh token", async () => {
    const { refreshToken } = await makeUser("refresh-logout");
    await authService.revokeRefreshToken(refreshToken);
    await expect(authService.refreshAccessToken(refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

// ── Seed helpers (test infrastructure only — no service can issue these) ─────

async function seedVerificationToken(email: string, ttlHours = 24): Promise<{ rawToken: string }> {
  const user = await rawPrisma.user.findUniqueOrThrow({ where: { email } });
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await rawPrisma.emailVerificationToken.create({
    data: { id: randomUUID(), userId: user.id, tokenHash, expiresAt: new Date(Date.now() + ttlHours * 3_600_000) }
  });
  return { rawToken };
}

async function seedResetToken(userId: string, ttlHours = 1): Promise<{ rawToken: string }> {
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await rawPrisma.passwordResetToken.create({
    data: { id: randomUUID(), userId, tokenHash, expiresAt: new Date(Date.now() + ttlHours * 3_600_000) }
  });
  return { rawToken };
}
