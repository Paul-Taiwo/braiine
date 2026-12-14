import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AuthService, _resetLoginFailures } from "../auth/auth.service.js";
import { EmailService } from "../auth/email/email.service.js";
import { SettingsService } from "./settings.service.js";
import { BillingService } from "../billing/billing.service.js";
import { ExportService } from "./export/export.service.js";
import { PrismaService } from "../../infra/prisma/prisma.service.js";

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

class StubBillingService {
  async getSubscription() { return null; }
}

class StubExportService {
  async requestExport() { return { jobId: 'stub', status: 'queued' as const }; }
  getExportStatus() { return { id: 'stub', status: 'queued' as const, downloadUrl: null, errorMessage: null, createdAt: new Date().toISOString() }; }
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const rawPrisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const prismaService = new StubPrismaService(rawPrisma);
const authService = new AuthService(prismaService, new StubEmailService() as unknown as EmailService);
const settingsService = new SettingsService(
  prismaService,
  new StubBillingService() as unknown as BillingService,
  new StubExportService() as unknown as ExportService,
);

const RUN_ID = Date.now();
let _seq = 0;

function makeEmail(label = "user"): string {
  return `test-${label}-${RUN_ID}-${++_seq}@e2e.local`;
}

const PASSWORD = "Secure1!";

async function makeUser(label = "user"): Promise<{ email: string; userId: string; tenantId: string }> {
  const email = makeEmail(label);
  const { userId } = await authService.register(email, PASSWORD);
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await rawPrisma.emailVerificationToken.create({
    data: { id: randomUUID(), userId, tokenHash, expiresAt: new Date(Date.now() + 86400000) }
  });
  await authService.verifyEmail(rawToken);
  const membership = await rawPrisma.userTenantMembership.findFirst({ where: { userId } });
  return { email, userId, tenantId: membership!.tenantId };
}

// ── Lifecycle ──────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await rawPrisma.$connect();
  _resetLoginFailures();
});

afterAll(async () => {
  const users = await rawPrisma.user.findMany({
    where: { email: { contains: `${RUN_ID}@e2e.local` } },
    select: { id: true, tenantMemberships: { select: { tenantId: true } } }
  });
  const tenantIds = new Set<string>();
  for (const u of users) {
    for (const m of u.tenantMemberships) tenantIds.add(m.tenantId);
  }
  for (const tid of tenantIds) {
    await rawPrisma.tenant.deleteMany({ where: { id: tid } });
  }
  await rawPrisma.user.deleteMany({ where: { email: { contains: `${RUN_ID}@e2e.local` } } });
  await rawPrisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("settings profile", () => {
  it("getProfile returns email + name", async () => {
    const { userId, email } = await makeUser("profile-get");
    const profile = await settingsService.getProfile(userId);
    expect(profile.email).toBe(email);
    expect(profile).toHaveProperty("name");
  });

  it("getProfile authMethods includes 'password' for email/password accounts", async () => {
    const { userId } = await makeUser("profile-authmethods");
    const profile = await settingsService.getProfile(userId);
    expect(profile.authMethods).toContain("password");
  });

  it("updateProfile updates name", async () => {
    const { userId } = await makeUser("profile-update");
    const updated = await settingsService.updateProfile(userId, { name: "New Name" });
    expect(updated.name).toBe("New Name");
  });
});

describe("settings workspace", () => {
  it("getWorkspace returns tenant name", async () => {
    const { tenantId } = await makeUser("workspace-get");
    const workspace = await settingsService.getWorkspace(tenantId);
    expect(workspace).toHaveProperty("name");
    expect(workspace).toHaveProperty("memberCount");
    expect(workspace.memberCount).toBeGreaterThanOrEqual(1);
  });
});

describe("deleteAccount", () => {
  it("sole tenant owner → ConflictException", async () => {
    const { userId, tenantId } = await makeUser("delete-sole");
    await expect(settingsService.deleteAccount(userId, tenantId)).rejects.toBeInstanceOf(ConflictException);
  });

  it("user with co-owner → deletion succeeds", async () => {
    const owner1 = await makeUser("delete-co1");
    // Add a second owner
    const owner2 = await makeUser("delete-co2");
    await rawPrisma.userTenantMembership.create({
      data: { userId: owner2.userId, tenantId: owner1.tenantId, role: "owner" },
    });

    await settingsService.deleteAccount(owner1.userId, owner1.tenantId);
    const user = await rawPrisma.user.findUnique({ where: { id: owner1.userId } });
    expect(user).toBeNull();
  });

  it("user with no tenant → deletion succeeds", async () => {
    // Create a user with no memberships
    const email = makeEmail("delete-notenant");
    const userId = randomUUID();
    await rawPrisma.user.create({ data: { id: userId, email, emailVerifiedAt: new Date() } });

    await settingsService.deleteAccount(userId, "nonexistent-tenant");
    const user = await rawPrisma.user.findUnique({ where: { id: userId } });
    expect(user).toBeNull();
  });
});

describe("hook tokens", () => {
  async function makeHookToken(userId: string, tenantId: string, host: string) {
    const raw = `obh_${randomBytes(24).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
    const prefix = raw.slice(0, 12);
    const tokenHash = createHash("sha256").update(raw).digest("hex");
    const row = await rawPrisma.hookToken.create({
      data: {
        userId,
        tenantId,
        tokenPrefix: prefix,
        tokenHash,
        label: `test ${host}`,
        host,
        scopes: ["brain.capture"],
      },
      select: { id: true },
    });
    return { id: row.id, raw, prefix, tokenHash };
  }

  it("listHookTokens hides revoked rows and other users' rows", async () => {
    const a = await makeUser("hook-list-a");
    const b = await makeUser("hook-list-b");
    const mine = await makeHookToken(a.userId, a.tenantId, "claude-code");
    const theirs = await makeHookToken(b.userId, b.tenantId, "cursor");
    await rawPrisma.hookToken.update({ where: { id: theirs.id }, data: { revokedAt: new Date() } });

    const list = await settingsService.listHookTokens(a.userId);
    expect(list.map((t) => t.id)).toEqual([mine.id]);
    expect(list[0].host).toBe("claude-code");
    expect(list[0].tokenPrefix).toBe(mine.prefix);
  });

  it("rotateHookToken changes hash, keeps row id, invalidates old raw", async () => {
    const u = await makeUser("hook-rotate");
    const original = await makeHookToken(u.userId, u.tenantId, "codex");

    const result = await settingsService.rotateHookToken(u.userId, original.id);
    expect(result.hookToken.startsWith("obh_")).toBe(true);
    expect(result.hookToken).not.toBe(original.raw);

    const newHash = createHash("sha256").update(result.hookToken).digest("hex");
    const row = await rawPrisma.hookToken.findUnique({ where: { id: original.id } });
    expect(row?.tokenHash).toBe(newHash);
    expect(row?.tokenHash).not.toBe(original.tokenHash);
  });

  it("rotateHookToken on someone else's token → NotFoundException", async () => {
    const a = await makeUser("hook-rotate-a");
    const b = await makeUser("hook-rotate-b");
    const theirs = await makeHookToken(b.userId, b.tenantId, "codex");
    await expect(settingsService.rotateHookToken(a.userId, theirs.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("revokeHookToken flips revokedAt; second call → NotFoundException", async () => {
    const u = await makeUser("hook-revoke");
    const t = await makeHookToken(u.userId, u.tenantId, "windsurf");

    await settingsService.revokeHookToken(u.userId, t.id);
    const row = await rawPrisma.hookToken.findUnique({ where: { id: t.id } });
    expect(row?.revokedAt).not.toBeNull();

    await expect(settingsService.revokeHookToken(u.userId, t.id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
