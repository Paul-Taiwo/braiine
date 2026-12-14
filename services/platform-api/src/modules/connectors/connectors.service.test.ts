import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { ConnectorAuthError, clearAdapters, registerAdapter, FakeAdapter } from "@one-brain/connectors";
import { ConnectorsService } from "./connectors.service.js";

const tenantIds: string[] = [];
const userIds: string[] = [];
const fake = new FakeAdapter();
const enqueue = vi.fn<(rootId: string, kind: string) => Promise<undefined>>(async () => undefined);
const service = new ConnectorsService(
  { client: prisma } as never,
  { enqueueSyncRoot: enqueue } as never
);

async function makeUser(): Promise<string> {
  const u = await prisma.user.create({ data: { email: `${randomUUID()}@test.local` } });
  userIds.push(u.id);
  return u.id;
}

async function makeTenant(opts: { isPersonal: boolean }): Promise<string> {
  const id = randomUUID();
  tenantIds.push(id);
  await prisma.tenant.create({
    data: {
      id,
      name: `t-${id.slice(0, 8)}`,
      isPersonal: opts.isPersonal,
      trialEndsAt: new Date(Date.now() + 5 * 86_400_000)
    }
  });
  return id;
}

beforeAll(() => {
  process.env.BILLING_ENFORCEMENT = "true";
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? "a".repeat(64);
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  clearAdapters();
  registerAdapter(fake);
});

afterAll(async () => {
  await prisma.syncRoot.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.connection.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("ConnectorsService", () => {
  it("createConnectionFromCallback stores encrypted credentials and workspace identity", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    expect(conn.kind).toBe("fake");
    const row = await prisma.connection.findUnique({ where: { id: conn.id } });
    expect(row?.externalWorkspaceId).toBe("fake-workspace");
    expect(row?.credentialsEncrypted).not.toContain("fake-token");
  });

  it("hands the provider's callback query to the adapter", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc",
      query: { installation_id: "42", setup_action: "install" } });
    expect(fake.lastExchangeQuery).toEqual({ installation_id: "42", setup_action: "install" });
  });

  it("addRoot enforces the plan sourceRoots cap and enqueues initial sync", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true }); // trial → cap 10
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    enqueue.mockClear();
    for (let i = 0; i < 10; i++) {
      await service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: `r${i}`, title: `R${i}`, rootType: "page" });
    }
    expect(enqueue).toHaveBeenCalledTimes(10);
    expect(enqueue).toHaveBeenLastCalledWith(expect.any(String), "initial");
    await expect(
      service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: "r10", title: "R10", rootType: "page" })
    ).rejects.toThrow(/source/i);
  });

  it("org tenant: member cannot mutate, admin can", async () => {
    const admin = await makeUser();
    const member = await makeUser();
    const tenantId = await makeTenant({ isPersonal: false });
    await prisma.userTenantMembership.create({ data: { userId: admin, tenantId, role: "admin" } });
    await prisma.userTenantMembership.create({ data: { userId: member, tenantId, role: "member" } });
    await expect(
      service.createConnectionFromCallback({ tenantId, userId: member, kind: "fake", code: "x" })
    ).rejects.toThrow(/admin/i);
    const conn = await service.createConnectionFromCallback({ tenantId, userId: admin, kind: "fake", code: "x" });
    expect(conn.id).toBeTruthy();
  });

  it("only owners and admins can list what a source offers to sync", async () => {
    const admin = await makeUser();
    const member = await makeUser();
    const tenantId = await makeTenant({ isPersonal: false });
    await prisma.userTenantMembership.create({ data: { userId: admin, tenantId, role: "admin" } });
    await prisma.userTenantMembership.create({ data: { userId: member, tenantId, role: "member" } });
    const conn = await service.createConnectionFromCallback({ tenantId, userId: admin, kind: "fake", code: "x" });
    await expect(service.listRootCandidates({ tenantId, userId: member, connectionId: conn.id })).rejects.toThrow(/admin/i);
    await expect(service.listRootCandidates({ tenantId, userId: admin, connectionId: conn.id })).resolves.toHaveProperty("candidates");
  });

  it("asks for re-authentication when the source rejects the token while listing", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    const listRoots = vi.spyOn(fake, "listRoots").mockRejectedValueOnce(new ConnectorAuthError("Fake API 401"));
    await expect(service.listRootCandidates({ tenantId, userId, connectionId: conn.id })).rejects.toThrow();
    const row = await prisma.connection.findUniqueOrThrow({ where: { id: conn.id } });
    expect(row.status).toBe("auth_error");
    listRoots.mockRestore();
  });

  it("removeRoot tombstones and disconnect pauses the connection", async () => {
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "abc" });
    const root = await service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: "r1", title: "R1", rootType: "page" });
    await service.removeRoot({ tenantId, userId, connectionId: conn.id, rootId: root.id });
    const row = await prisma.syncRoot.findUnique({ where: { id: root.id } });
    expect(row?.deletedAt).toBeTruthy();
    await service.disconnect({ tenantId, userId, connectionId: conn.id });
    const c = await prisma.connection.findUnique({ where: { id: conn.id } });
    expect(c?.status).toBe("disconnected");
  });

  it("authorize-url state round-trips through verifyState", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";
    const userId = await makeUser();
    const tenantId = await makeTenant({ isPersonal: true });
    const { url } = await service.buildAuthorizeUrl({ tenantId, userId, kind: "fake" });
    const state = new URL(url).searchParams.get("state")!;
    expect(service.verifyState(state)).toMatchObject({ tenantId, userId, kind: "fake" });
  });

  it("only owners and admins get a sign-in link for a source", async () => {
    const admin = await makeUser();
    const member = await makeUser();
    const tenantId = await makeTenant({ isPersonal: false });
    await prisma.userTenantMembership.create({ data: { userId: admin, tenantId, role: "admin" } });
    await prisma.userTenantMembership.create({ data: { userId: member, tenantId, role: "member" } });
    await expect(service.buildAuthorizeUrl({ tenantId, userId: member, kind: "fake" })).rejects.toThrow(/admin/i);
    await expect(service.buildAuthorizeUrl({ tenantId, userId: admin, kind: "fake" })).resolves.toHaveProperty("url");
  });
});

describe("addRoot with enforcement off", () => {
  it("dormant tenant still gets the trial source cap", async () => {
    delete process.env.BILLING_ENFORCEMENT;
    try {
      const userId = await makeUser();
      const tenantId = randomUUID();
      tenantIds.push(tenantId);
      await prisma.tenant.create({
        data: { id: tenantId, name: `t-${tenantId.slice(0, 8)}`, isPersonal: true, trialEndsAt: new Date(Date.now() - 86_400_000) }
      });
      const conn = await service.createConnectionFromCallback({ tenantId, userId, kind: "fake", code: "x" });
      const root = await service.addRoot({ tenantId, userId, connectionId: conn.id, externalId: "r1", title: "R1", rootType: "page" });
      expect(root.id).toBeTruthy();
    } finally {
      process.env.BILLING_ENFORCEMENT = "true";
    }
  });
});
