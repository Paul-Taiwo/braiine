import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { applyEnv, databaseUrl } from "./env.js";
import { readConfig, vectorsByFor, withLock, writeConfig, type LocalConfig } from "./home.js";
import { canBind, ensurePg0, findFreePort, pg0Running, startPg0 } from "./pg0.js";
import { ensurePrismaRuntime, packageDir, packageVersion, runPrisma } from "./runtime.js";

const PLACEHOLDER_EMAIL = "local@one-brain.invalid";
const WORKSPACE_NAME = "Local workspace";
const OWNER_ROLE = "owner";
const PASSWORD_BYTES = 24;

async function freePortOtherThan(taken: number): Promise<number> {
  for (;;) {
    const port = await findFreePort();
    if (port !== taken) return port;
  }
}

async function newConfig(): Promise<LocalConfig> {
  const databasePort = await findFreePort();
  return {
    version: 1,
    email: null,
    userId: randomUUID(),
    tenantId: randomUUID(),
    search: { mode: "text", vectorsBy: vectorsByFor("text"), generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: databasePort, password: randomBytes(PASSWORD_BYTES).toString("hex") },
    server: { port: await freePortOtherThan(databasePort) },
    migratedWith: null,
  };
}

export async function ensureIdentity(config: LocalConfig): Promise<void> {
  const { prisma } = await import("@one-brain/db");
  const { createTenant } = await import("@one-brain/continuity-writes");
  const email = config.email ?? PLACEHOLDER_EMAIL;
  await prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { id: config.userId } });
    if (existing) {
      if (existing.email !== email) await tx.user.update({ where: { id: config.userId }, data: { email } });
      return;
    }
    await createTenant(tx, { id: config.tenantId, name: WORKSPACE_NAME, isPersonal: true });
    await tx.user.create({ data: { id: config.userId, email } });
    await tx.userTenantMembership.create({ data: { userId: config.userId, tenantId: config.tenantId, role: OWNER_ROLE } });
  });
}

export async function ensureDatabase(config: LocalConfig): Promise<LocalConfig> {
  await ensurePg0();
  await ensurePrismaRuntime();
  let current = config;
  if (!(await pg0Running()) && !(await canBind(current.database.port))) {
    current = { ...current, database: { ...current.database, port: await findFreePort() } };
    writeConfig(current);
  }
  applyEnv(current);
  await startPg0(current.database.port, current.database.password);
  const version = packageVersion();
  if (current.migratedWith !== version) {
    const schema = join(packageDir, "prisma", "schema.prisma");
    await runPrisma(["migrate", "deploy", "--schema", schema], { DATABASE_URL: databaseUrl(current) });
    current = { ...current, migratedWith: version };
    writeConfig(current);
  }
  await ensureIdentity(current);
  return current;
}

type ReadyOptions = { interactive: boolean };

export const ensureReady: (options: ReadyOptions) => Promise<LocalConfig> = async ({ interactive }) => {
  const setup = await import("./setup.js");
  const answers = interactive && readConfig() === null ? await setup.collectAnswers(null, true) : null;
  const { config, pending } = await withLock(async () => {
    const saved = readConfig();
    let current = saved ?? (await newConfig());
    if (answers) current = await setup.adoptAnswers(current, answers, saved === null);
    if (!saved || JSON.stringify(current) !== JSON.stringify(saved)) writeConfig(current);
    const ready = await ensureDatabase(current);
    const pending = ready.search.vectorsBy !== vectorsByFor(ready.search.mode);
    if (pending) await setup.queueInterruptedReembed(ready);
    return { config: ready, pending };
  });
  if (pending) setup.watchReembed(config);
  return config;
};
