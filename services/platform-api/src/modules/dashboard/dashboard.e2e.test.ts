import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AuthService, _resetLoginFailures } from "../auth/auth.service.js";
import { EmailService } from "../auth/email/email.service.js";
import { DashboardService } from "./dashboard.service.js";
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

// ── Fixtures ──────────────────────────────────────────────────────────────────

const rawPrisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const prismaService = new StubPrismaService(rawPrisma);
const authService = new AuthService(prismaService, new StubEmailService() as unknown as EmailService);
const dashboardService = new DashboardService(prismaService);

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
  for (const u of users) {
    for (const m of u.tenantMemberships) {
      await rawPrisma.tenant.deleteMany({ where: { id: m.tenantId } });
    }
  }
  await rawPrisma.user.deleteMany({ where: { email: { contains: `${RUN_ID}@e2e.local` } } });
  await rawPrisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("dashboard", () => {
  it("getOverview returns expected shape", async () => {
    const { tenantId } = await makeUser("dashboard-overview");
    const overview = await dashboardService.getOverview(tenantId);
    expect(overview).toBeTruthy();
    expect(overview).toHaveProperty("continuityHealth");
    expect(overview).toHaveProperty("exceptions");
    expect(overview).toHaveProperty("recentActivity");
    expect(overview).toHaveProperty("quickActions");
    expect(overview).toHaveProperty("stats");
    expect(overview).toHaveProperty("onboarding");
  });
});
