import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AuthService, _resetLoginFailures } from "../auth/auth.service.js";
import { EmailService } from "../auth/email/email.service.js";
import { DashboardService } from "./dashboard.service.js";
import { PrismaService } from "../../infra/prisma/prisma.service.js";
import { withContinuityClock } from "@one-brain/continuity-writes";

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
  it("excludes an expired fact from stale counts under the continuity clock", async () => {
    const { tenantId, userId } = await makeUser("dashboard-clock");
    const advanced = new Date(Date.now() + 60_000);
    await rawPrisma.fact.create({ data: {
      id: randomUUID(), tenantId, key: `clock.stale.${randomUUID()}`,
      valueJson: { value: "expired" }, scopeType: "individual", scopeId: userId,
      validUntil: new Date(advanced.getTime() - 1000), storedBy: userId,
    } });
    const overview = await withContinuityClock(() => advanced,
      () => dashboardService.getOverview(tenantId, userId));
    expect(overview.continuityHealth.staleFacts).toBe(0);
  });
  it("getOverview returns expected shape", async () => {
    const { tenantId, userId } = await makeUser("dashboard-overview");
    const overview = await dashboardService.getOverview(tenantId, userId);
    expect(overview).toBeTruthy();
    expect(overview).toHaveProperty("continuityHealth");
    expect(overview).toHaveProperty("exceptions");
    expect(overview).toHaveProperty("recentActivity");
    expect(overview).toHaveProperty("quickActions");
    expect(overview).toHaveProperty("stats");
    expect(overview).toHaveProperty("onboarding");
  });

  it("shows a browser task-status transition in overview and paginated activity", async () => {
    const { tenantId, userId } = await makeUser("dashboard-task-audit");
    const eventId = randomUUID();
    await rawPrisma.eventLog.create({ data: {
      id: eventId, tenantId, scopeType: "individual", scopeId: userId,
      eventType: "knowledge.task_status_changed", actorId: userId,
      sourceType: "platform-api", sourceRef: `task://${randomUUID()}`,
      payloadJson: {
        title: "Review launch blocker", fromStatus: "open", toStatus: "blocked",
        fromRevision: 1, toRevision: 2,
      },
      idempotencyKey: randomUUID(),
    } });

    const expected = {
      id: eventId, eventType: "knowledge.task_status_changed", actorId: userId,
      summary: "Review launch blocker: open → blocked",
    };
    await expect(dashboardService.getOverview(tenantId, userId)).resolves.toMatchObject({
      recentActivity: { items: [expected] },
    });
    const page = await dashboardService.getActivityPage(tenantId, userId, undefined, undefined, 10);
    expect(page.items).toMatchObject([expected]);
  });

  it("counts visible MCP tasks and observed resume calls without private or closed work", async () => {
    const { tenantId, userId } = await makeUser("dashboard-continuity");
    const other = await makeUser("dashboard-other-tenant");
    const otherActorId = randomUUID();
    const task = (title: string, scopeType: string, scopeId: string, status: string, ownerTenantId = tenantId) => ({
      id: randomUUID(), tenantId: ownerTenantId, title, scopeType, scopeId, status,
    });
    await rawPrisma.task.createMany({ data: [
      task("Org open", "org", tenantId, "open"),
      task("Project blocked", "project", "billing", "blocked"),
      task("Mine open", "individual", userId, "open"),
      task("Another person's private work", "individual", otherActorId, "open"),
      task("Completed", "org", tenantId, "done"),
      task("Archived", "org", tenantId, "archived"),
      task("Another tenant", "org", other.tenantId, "open", other.tenantId),
    ] });
    const event = (eventType: string, actorId: string, createdAt = new Date()) => ({
      id: randomUUID(), tenantId, scopeType: "individual", scopeId: actorId,
      eventType, actorId, sourceRef: "tool://brain_resume_state", idempotencyKey: randomUUID(), createdAt,
    });
    await rawPrisma.eventLog.createMany({ data: [
      event("tool_call.success", userId),
      event("tool_call.failure", userId),
      event("tool_call.success", otherActorId),
      event("tool_call.success", userId, new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)),
    ] });

    const overview = await dashboardService.getOverview(tenantId, userId);
    expect(overview.continuityHealth.openCommitments).toBe(3);
    expect(overview.continuityHealth.resumeCalls).toBe(1);
    expect(overview.quickActions).toContainEqual({ label: "Open work", count: 3, href: "/knowledge?type=task" });
  });

  it("keeps another member's private events and failures out of activity and exceptions", async () => {
    const { tenantId, userId } = await makeUser("dashboard-activity-scope");
    const otherActorId = randomUUID();
    const base = Date.now();
    const orgEventId = randomUUID();
    const ownEventId = randomUUID();
    const privateEventId = randomUUID();
    const privateErrorId = randomUUID();
    await rawPrisma.eventLog.createMany({ data: [
      { id: orgEventId, tenantId, scopeType: "org", scopeId: tenantId, eventType: "task.updated", actorId: otherActorId, idempotencyKey: randomUUID(), createdAt: new Date(base - 2000) },
      { id: ownEventId, tenantId, scopeType: "individual", scopeId: userId, eventType: "my.progress", actorId: userId, idempotencyKey: randomUUID(), createdAt: new Date(base - 1000) },
      { id: privateEventId, tenantId, scopeType: "individual", scopeId: otherActorId, eventType: "salary.review_private", actorId: otherActorId, idempotencyKey: randomUUID(), createdAt: new Date(base) },
      { id: privateErrorId, tenantId, scopeType: "individual", scopeId: otherActorId, eventType: "error.private", actorId: otherActorId, payloadJson: { message: "private failure detail" }, idempotencyKey: randomUUID(), createdAt: new Date(base + 1000) },
    ] });
    await rawPrisma.projectionJob.create({ data: {
      id: randomUUID(), tenantId, eventId: privateErrorId, status: "failed", lastError: "private projection detail",
    } });

    const overview = await dashboardService.getOverview(tenantId, userId);
    expect(overview.recentActivity.items.map((item) => item.eventType)).toEqual(["my.progress", "task.updated"]);
    expect(overview.exceptions).toEqual([]);

    const first = await dashboardService.getActivityPage(tenantId, userId, undefined, undefined, 1);
    expect(first.items.map((item) => item.eventType)).toEqual(["my.progress"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await dashboardService.getActivityPage(tenantId, userId, undefined, first.nextCursor!, 1);
    expect(second.items.map((item) => item.eventType)).toEqual(["task.updated"]);
    expect(second.nextCursor).toBeNull();
  });

  it("hides audit activity for a fact denied by record ACL", async () => {
    const { tenantId, userId } = await makeUser("dashboard-record-acl");
    const deniedFactId = randomUUID();
    const allowedFactId = randomUUID();
    const deniedEventId = randomUUID();
    const allowedEventId = randomUUID();
    await rawPrisma.fact.createMany({ data: [
      { id: deniedFactId, tenantId, scopeType: "org", scopeId: tenantId,
        key: "privateprovider", valueJson: { value: "secret" }, storedBy: userId },
      { id: allowedFactId, tenantId, scopeType: "org", scopeId: tenantId,
        key: "publicprovider", valueJson: { value: "shared" }, storedBy: userId },
    ] });
    await rawPrisma.eventLog.createMany({ data: [
      { id: deniedEventId, tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "auto.brain_upsert_fact", sourceRef: "tool://brain_upsert_fact",
        payloadJson: { id: deniedFactId, label: "privateprovider" }, idempotencyKey: randomUUID() },
      { id: allowedEventId, tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "auto.brain_upsert_fact", sourceRef: "tool://brain_upsert_fact",
        payloadJson: { id: allowedFactId, label: "publicprovider" }, idempotencyKey: randomUUID() },
    ] });
    await rawPrisma.aclRule.create({ data: {
      id: randomUUID(), tenantId, resourceType: "fact", resourceId: deniedFactId,
      subjectType: "principal", subjectId: userId, effect: "deny",
    } });

    const overview = await dashboardService.getOverview(tenantId, userId);
    const page = await dashboardService.getActivityPage(tenantId, userId, undefined, undefined, 10);
    for (const activity of [overview.recentActivity.items, page.items]) {
      expect(activity.map((item) => item.id)).toContain(allowedEventId);
      expect(activity.map((item) => item.id)).not.toContain(deniedEventId);
    }
  });

  it("shows a terminal projection conflict as an exception", async () => {
    const { tenantId, userId } = await makeUser("dashboard-dead-projection");
    const eventId = randomUUID();
    const jobId = randomUUID();
    await rawPrisma.eventLog.create({ data: {
      id: eventId, tenantId, scopeType: "individual", scopeId: userId,
      eventType: "task.updated", actorId: userId, idempotencyKey: randomUUID()
    } });
    await rawPrisma.projectionJob.create({ data: {
      id: jobId, tenantId, eventId, status: "dead",
      lastError: "VERSION_CONFLICT: Task changed before projection"
    } });

    const overview = await dashboardService.getOverview(tenantId, userId);
    expect(overview.exceptions).toContainEqual(expect.objectContaining({
      id: jobId, type: "projection_job.dead",
      message: "VERSION_CONFLICT: Task changed before projection"
    }));
    expect(overview.quickActions).toContainEqual({
      label: "Failed projections", count: 1, href: "/knowledge?filter=errors"
    });
  });
});
