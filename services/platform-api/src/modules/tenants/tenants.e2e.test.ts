import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AuthService, _resetLoginFailures } from "../auth/auth.service.js";
import { EmailService } from "../auth/email/email.service.js";
import { TenantsService } from "./tenants.service.js";
import { PrismaService } from "../../infra/prisma/prisma.service.js";

// ── Stubs ─────────────────────────────────────────────────────────────────────

class StubEmailService {
  async sendWelcome() {}
  async sendPasswordReset() {}
  async sendPasswordChanged() {}
  async sendVerificationEmail() {}
  async send() {}
}

class StubPrismaService extends PrismaService {
  override readonly client: PrismaClient;
  constructor(_client: PrismaClient) { super(); this.client = _client; }
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const rawPrisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const prismaService = new StubPrismaService(rawPrisma);
const stubEmail = new StubEmailService() as unknown as EmailService;
const authService = new AuthService(prismaService, stubEmail);
const tenantsService = new TenantsService(prismaService, stubEmail);

const RUN_ID = Date.now();
let _seq = 0;

function makeEmail(label = "user"): string {
  return `test-${label}-${RUN_ID}-${++_seq}@e2e.local`;
}

const PASSWORD = "Secure1!";

async function makeUser(label = "user"): Promise<{ email: string; userId: string; tenantId: string; accessToken: string; refreshToken: string }> {
  const email = makeEmail(label);
  const { userId } = await authService.register(email, PASSWORD);
  // Verify email
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const user = await rawPrisma.user.findUniqueOrThrow({ where: { email } });
  await rawPrisma.emailVerificationToken.create({
    data: { id: randomUUID(), userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 86400000) }
  });
  const { accessToken, refreshToken } = await authService.verifyEmail(rawToken);
  const membership = await rawPrisma.userTenantMembership.findFirst({ where: { userId } });
  return { email, userId, tenantId: membership!.tenantId, accessToken, refreshToken };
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
  // Clean up users that may not have tenants (invite-accepted users)
  await rawPrisma.user.deleteMany({ where: { email: { contains: `${RUN_ID}@e2e.local` } } });
  await rawPrisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("create organization", () => {
  it("seeds the starter conventions in the new organization", async () => {
    const owner = await makeUser("org-starters");
    const { id } = await tenantsService.createOrganization(owner.userId, "Starter org");
    expect((await rawPrisma.convention.findMany({ where: { tenantId: id, scopeType: "org", scopeId: id },
      select: { key: true } })).map((convention) => convention.key).sort())
      .toEqual(["facts.store_outcomes", "handoff.always_store", "resume.call_first"]);
  });
});

describe("tenant invites", () => {
  it("owner invites by email → TenantInvite created", async () => {
    const owner = await makeUser("invite-owner");
    const inviteeEmail = makeEmail("invitee");
    const { inviteId } = await tenantsService.inviteMember(owner.tenantId, owner.userId, inviteeEmail);
    expect(typeof inviteId).toBe("string");

    const invite = await rawPrisma.tenantInvite.findUnique({ where: { id: inviteId } });
    expect(invite).toBeTruthy();
    expect(invite!.email).toBe(inviteeEmail);
    expect(invite!.tenantId).toBe(owner.tenantId);
  });

  it("accept valid invite (new user) → member of tenant, tokens issued", async () => {
    const owner = await makeUser("accept-owner");
    const inviteeEmail = makeEmail("accept-new");
    await tenantsService.inviteMember(owner.tenantId, owner.userId, inviteeEmail);

    const invite = await rawPrisma.tenantInvite.findFirst({ where: { email: inviteeEmail } });
    // Reconstruct the raw token from the hash — we need to seed it directly
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await rawPrisma.tenantInvite.update({
      where: { id: invite!.id },
      data: { tokenHash },
    });

    const { accessToken, refreshToken } = await authService.acceptInvite(rawToken, PASSWORD, "New User");
    expect(accessToken.split(".").length).toBe(3);
    expect(refreshToken.length).toBe(64);

    const membership = await rawPrisma.userTenantMembership.findFirst({
      where: { tenantId: owner.tenantId, user: { email: inviteeEmail } },
    });
    expect(membership).toBeTruthy();
    expect(membership!.role).toBe("member");
  });

  it("accept valid invite (existing user) → auto-joined", async () => {
    const owner = await makeUser("accept-exist-owner");
    const existingUser = await makeUser("accept-exist-user");

    // Invite the existing user
    await tenantsService.inviteMember(owner.tenantId, owner.userId, existingUser.email);
    const invite = await rawPrisma.tenantInvite.findFirst({
      where: { email: existingUser.email, tenantId: owner.tenantId },
    });
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await rawPrisma.tenantInvite.update({
      where: { id: invite!.id },
      data: { tokenHash },
    });

    const { accessToken } = await authService.acceptInvite(rawToken);
    expect(accessToken.split(".").length).toBe(3);

    const membership = await rawPrisma.userTenantMembership.findFirst({
      where: { tenantId: owner.tenantId, userId: existingUser.userId },
    });
    expect(membership).toBeTruthy();
  });

  it("accept expired invite → BadRequestException", async () => {
    const owner = await makeUser("accept-expired-owner");
    const inviteeEmail = makeEmail("accept-expired");
    await tenantsService.inviteMember(owner.tenantId, owner.userId, inviteeEmail);

    const invite = await rawPrisma.tenantInvite.findFirst({ where: { email: inviteeEmail } });
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await rawPrisma.tenantInvite.update({
      where: { id: invite!.id },
      data: { tokenHash, expiresAt: new Date(Date.now() - 1000) },
    });

    await expect(authService.acceptInvite(rawToken, PASSWORD)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("accept already-accepted invite → BadRequestException", async () => {
    const owner = await makeUser("accept-dup-owner");
    const inviteeEmail = makeEmail("accept-dup");
    await tenantsService.inviteMember(owner.tenantId, owner.userId, inviteeEmail);

    const invite = await rawPrisma.tenantInvite.findFirst({ where: { email: inviteeEmail } });
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    await rawPrisma.tenantInvite.update({
      where: { id: invite!.id },
      data: { tokenHash },
    });

    await authService.acceptInvite(rawToken, PASSWORD, "First");
    // Re-seed a second token attempt on the same invite — but it's already accepted
    const rawToken2 = randomBytes(32).toString("hex");
    const tokenHash2 = createHash("sha256").update(rawToken2).digest("hex");
    await rawPrisma.tenantInvite.update({
      where: { id: invite!.id },
      data: { tokenHash: tokenHash2 },
    });
    await expect(authService.acceptInvite(rawToken2, PASSWORD, "Second")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("non-owner invite attempt → ForbiddenException", async () => {
    const owner = await makeUser("noninvite-owner");
    const member = await makeUser("noninvite-member");

    // Make member a member (not owner) of owner's tenant
    await rawPrisma.userTenantMembership.create({
      data: { userId: member.userId, tenantId: owner.tenantId, role: "member" },
    });

    const inviteeEmail = makeEmail("noninvite-target");
    await expect(
      tenantsService.inviteMember(owner.tenantId, member.userId, inviteeEmail)
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("duplicate member invite → ConflictException", async () => {
    const owner = await makeUser("dup-owner");
    // owner is already a member of their own tenant
    await expect(
      tenantsService.inviteMember(owner.tenantId, owner.userId, owner.email)
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("remove last owner → BadRequestException", async () => {
    const owner = await makeUser("remove-last-owner");
    await expect(
      tenantsService.removeMember(owner.tenantId, owner.userId, owner.userId)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
