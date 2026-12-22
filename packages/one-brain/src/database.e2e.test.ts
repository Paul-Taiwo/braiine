import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureReady } from "./database.js";
import { paths, readConfig, vectorsByFor, writeConfig } from "./home.js";
import { stopPg0 } from "./pg0.js";
import { packageVersion } from "./runtime.js";

const CONFIG_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
const STARTUP_SETTLE_MS = 1500;
const WATCH_POLL_WAIT_MS = 5000;
const OUTBOX_WHERE = { queueName: "vector-index" };

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function database() {
  const { prisma } = await import("@one-brain/db");
  return prisma;
}

async function reconnect(): Promise<void> {
  await (await database()).$disconnect();
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.resetModules();
}

async function counts() {
  const prisma = await database();
  return {
    users: await prisma.user.count(),
    tenants: await prisma.tenant.count(),
    memberships: await prisma.userTenantMembership.count(),
  };
}

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("a first run that fails half-way", () => {
  let tmp = "";
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(() => {
    savedEnv = { ...process.env };
    tmp = mkdtempSync(join(tmpdir(), "ob-db-e2e-"));
    process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
    delete process.env.PG0_HOME;
    mkdirSync(process.env.ONE_BRAIN_HOME, { recursive: true, mode: PRIVATE_DIR_MODE });
  });

  afterAll(async () => {
    try {
      if (existsSync(paths.pg0Bin())) await stopPg0();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the first password when the first run fails half-way", async () => {
    process.env.PATH = join(tmp, "no-npm-here");
    await expect(ensureReady({ interactive: false })).rejects.toThrow();
    process.env.PATH = savedEnv.PATH;
    const saved = readConfig();
    expect(saved).not.toBeNull();
    const config = await ensureReady({ interactive: false });
    expect(config.userId).toBe(saved?.userId);
    expect(config.tenantId).toBe(saved?.tenantId);
    expect(config.database.password).toBe(saved?.database.password);
    await reconnect();
  });
});

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("database and identity", () => {
  let tmp = "";
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(() => {
    savedEnv = { ...process.env };
    tmp = mkdtempSync(join(tmpdir(), "ob-db-e2e-"));
    process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
    delete process.env.PG0_HOME;
    mkdirSync(process.env.ONE_BRAIN_HOME, { recursive: true, mode: PRIVATE_DIR_MODE });
  });

  afterAll(async () => {
    try {
      if (existsSync(paths.pg0Bin())) await stopPg0();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("gets an empty home ready", async () => {
    const config = await ensureReady({ interactive: false });
    expect(readConfig()).toEqual(config);
    expect(statSync(paths.config()).mode & 0o777).toBe(CONFIG_MODE);
    expect(config.migratedWith).toBe(packageVersion());
    const prisma = await database();
    await expect(prisma.$queryRaw`SELECT 1 AS ok`).resolves.toHaveLength(1);
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: config.userId }]);
    expect(await prisma.tenant.findMany({ select: { id: true } })).toEqual([{ id: config.tenantId }]);
    expect(
      await prisma.userTenantMembership.findMany({ select: { userId: true, tenantId: true, role: true } }),
    ).toEqual([{ userId: config.userId, tenantId: config.tenantId, role: "owner" }]);
  });

  it("changes nothing the second time", async () => {
    const first = readConfig();
    const before = await counts();
    const second = await ensureReady({ interactive: false });
    expect(second.userId).toBe(first?.userId);
    expect(second.tenantId).toBe(first?.tenantId);
    expect(second.database).toEqual(first?.database);
    expect(await counts()).toEqual(before);
  });

  it("moves to a free port when the saved one is taken", async () => {
    const first = readConfig();
    const before = await counts();
    await reconnect();
    await stopPg0();
    const blocker: Server = createServer();
    await new Promise<void>((resolve) => blocker.listen(first?.database.port, "127.0.0.1", resolve));
    try {
      const moved = await ensureReady({ interactive: false });
      expect(moved.database.port).not.toBe(first?.database.port);
      expect(readConfig()?.database.port).toBe(moved.database.port);
      expect(await counts()).toEqual(before);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it("queues a pending re-embed at start-up without processing any of it", async () => {
    const { writeTaskForPrincipal } = await import("@one-brain/continuity-writes");
    const prisma = await database();
    const config = readConfig();
    if (!config) throw new Error("No config.");
    await writeTaskForPrincipal(
      { id: "task-pending", tenantId: config.tenantId, title: "Pending", status: "open", scope: { scopeType: "org", scopeId: config.tenantId } },
      { kind: "user", userId: config.userId },
    );
    writeConfig({ ...config, search: { mode: "text", vectorsBy: vectorsByFor("local"), generation: 2 } });
    await ensureReady({ interactive: false });
    await pause(STARTUP_SETTLE_MS);
    const rows = await prisma.continuityOutbox.findMany({ where: { tenantId: config.tenantId, ...OUTBOX_WHERE } });
    expect(rows.filter((row) => row.jobKey.endsWith(":g2")).length).toBeGreaterThan(0);
    expect(rows.every((row) => row.status === "pending")).toBe(true);
  });

  it("does not save the vector source from a watcher for an older generation", async () => {
    const prisma = await database();
    const config = readConfig();
    if (!config) throw new Error("No config.");
    writeConfig({ ...config, search: { ...config.search, generation: config.search.generation + 1 } });
    await prisma.continuityOutbox.updateMany({ where: { tenantId: config.tenantId, ...OUTBOX_WHERE }, data: { status: "sent" } });
    await pause(WATCH_POLL_WAIT_MS);
    expect(readConfig()?.search).toMatchObject({ vectorsBy: vectorsByFor("local"), generation: config.search.generation + 1 });
  });

  it("saves the vector source once the watcher's own generation has no open jobs", async () => {
    const prisma = await database();
    const config = await ensureReady({ interactive: false });
    await prisma.continuityOutbox.updateMany({ where: { tenantId: config.tenantId, ...OUTBOX_WHERE }, data: { status: "sent" } });
    await pause(WATCH_POLL_WAIT_MS);
    expect(readConfig()?.search.vectorsBy).toBe(vectorsByFor("text"));
  });
});
