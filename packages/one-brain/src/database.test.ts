import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { writeDecisionForPrincipal } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { ensureIdentity } from "./database.js";
import { vectorsByFor, type LocalConfig } from "./home.js";

const created: { userId: string; tenantId: string }[] = [];

function config(email: string | null = null): LocalConfig {
  const ids = { userId: randomUUID(), tenantId: randomUUID() };
  created.push(ids);
  return {
    version: 1,
    email,
    ...ids,
    search: { mode: "text", vectorsBy: vectorsByFor("text"), generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: "x" },
    server: { port: 2 },
    migratedWith: null,
  };
}

async function counts(local: LocalConfig) {
  return {
    users: await prisma.user.count({ where: { id: local.userId } }),
    tenants: await prisma.tenant.count({ where: { id: local.tenantId } }),
    conventions: await prisma.convention.count({ where: { tenantId: local.tenantId } }),
    memberships: await prisma.userTenantMembership.count({ where: { userId: local.userId, tenantId: local.tenantId, role: "owner" } }),
  };
}

afterEach(async () => {
  for (const { userId, tenantId } of created.splice(0)) {
    await prisma.continuityOutbox.deleteMany({ where: { tenantId } });
    await prisma.continuityOperation.deleteMany({ where: { tenantId } });
    await prisma.vectorRecord.deleteMany({ where: { tenantId } });
    await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
    await prisma.workingState.deleteMany({ where: { tenantId } });
    await prisma.eventLog.deleteMany({ where: { tenantId } });
    await prisma.decisionRevision.deleteMany({ where: { tenantId } });
    await prisma.decision.deleteMany({ where: { tenantId } });
    await prisma.conventionRevision.deleteMany({ where: { tenantId } });
    await prisma.convention.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
});

describe("ensureIdentity", () => {
  it("creates one user, one personal workspace with starter conventions, and one owner membership", async () => {
    const local = config("me@example.com");
    await ensureIdentity(local);
    const found = await counts(local);
    expect(found).toMatchObject({ users: 1, tenants: 1, memberships: 1 });
    expect(found.conventions).toBeGreaterThan(0);
    expect((await prisma.tenant.findUniqueOrThrow({ where: { id: local.tenantId } })).isPersonal).toBe(true);
  });

  it("changes nothing the second time", async () => {
    const local = config("me@example.com");
    await ensureIdentity(local);
    const first = await counts(local);
    await ensureIdentity(local);
    expect(await counts(local)).toEqual(first);
  });

  it("updates the email when it changed", async () => {
    const local = config("me@example.com");
    await ensureIdentity(local);
    await ensureIdentity({ ...local, email: "new@example.com" });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: local.userId } })).email).toBe("new@example.com");
  });

  it("uses a placeholder email when none was given", async () => {
    const local = config(null);
    await ensureIdentity(local);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: local.userId } });
    expect(user.email).toBe("local@one-brain.invalid");
  });

  it("lets a write succeed for the new identity", async () => {
    const local = config("me@example.com");
    await ensureIdentity(local);
    const principal = { kind: "user" as const, userId: local.userId };
    await expect(
      writeDecisionForPrincipal(
        {
          id: `decision-${randomUUID()}`,
          tenantId: local.tenantId,
          title: "First decision",
          status: "accepted",
          operationId: randomUUID(),
          scope: { scopeType: "org", scopeId: local.tenantId },
        },
        principal,
      ),
    ).resolves.toMatchObject({ changed: true });
  });
});
