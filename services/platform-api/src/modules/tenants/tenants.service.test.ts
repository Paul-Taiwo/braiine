import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { TenantsService } from "./tenants.service.js";

const emailStub = { send: async () => undefined } as never;
const service = new TenantsService({ client: prisma } as never, emailStub);

const tenantIds: string[] = [];
const userIds: string[] = [];

async function makeUser(): Promise<string> {
  const u = await prisma.user.create({ data: { email: `${randomUUID()}@test.local` } });
  userIds.push(u.id);
  return u.id;
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }
  });
});

afterAll(async () => {
  await prisma.tenantInvite.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.convention.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("inviteMember seat cap", () => {
  it("rejects the 11th seat on an org (10 members)", async () => {
    const ownerId = await makeUser();
    const { id: tenantId } = await service.createOrganization(ownerId, `cap-test-${randomUUID().slice(0, 8)}`);
    tenantIds.push(tenantId);

    for (let i = 0; i < 9; i++) {
      const memberId = await makeUser();
      await prisma.userTenantMembership.create({ data: { userId: memberId, tenantId, role: "member" } });
    }

    await expect(service.inviteMember(tenantId, ownerId, "eleventh@test.local", "member")).rejects.toThrow(/seat/i);
  });

  it("counts pending invites toward the cap", async () => {
    const ownerId = await makeUser();
    const { id: tenantId } = await service.createOrganization(ownerId, `cap-inv-${randomUUID().slice(0, 8)}`);
    tenantIds.push(tenantId);

    for (let i = 0; i < 5; i++) {
      const memberId = await makeUser();
      await prisma.userTenantMembership.create({ data: { userId: memberId, tenantId, role: "member" } });
    }
    for (let i = 0; i < 4; i++) {
      await service.inviteMember(tenantId, ownerId, `pending-${i}-${randomUUID().slice(0, 6)}@test.local`, "member");
    }

    await expect(service.inviteMember(tenantId, ownerId, "one-too-many@test.local", "member")).rejects.toThrow(/seat/i);
  });

  it("allows invites below the cap", async () => {
    const ownerId = await makeUser();
    const { id: tenantId } = await service.createOrganization(ownerId, `cap-ok-${randomUUID().slice(0, 8)}`);
    tenantIds.push(tenantId);

    const result = await service.inviteMember(tenantId, ownerId, `fine-${randomUUID().slice(0, 6)}@test.local`, "member");
    expect(result.inviteId).toBeTruthy();
  });
});

describe("deleteOrganization", () => {
  it("deletes a new organization together with its starter conventions", async () => {
    const ownerId = await makeUser();
    const { id: tenantId } = await service.createOrganization(ownerId, `delete-test-${randomUUID().slice(0, 8)}`);
    await expect(service.deleteOrganization(tenantId, ownerId)).resolves.toEqual({ ok: true });
    expect(await prisma.tenant.findUnique({ where: { id: tenantId } })).toBeNull();
    expect(await prisma.convention.count({ where: { tenantId } })).toBe(0);
  });
});
