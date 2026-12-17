import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lock } from "proper-lockfile";

export type SearchMode = "text" | "local" | "openai";

export type LocalConfig = {
  version: 1;
  email: string | null;
  userId: string;
  tenantId: string;
  search: { mode: SearchMode; vectorsBy: string; generation: number };
  extraction: boolean;
  openaiApiKey: string | null;
  database: { port: number; password: string };
  server: { port: number };
  migratedWith: string | null;
};

const LOCK_RETRY_MS = 100;
const LOCK_STALE_MS = 120_000;
const LOCK_UPDATE_MS = 10_000;
const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
const TOOK_OVER_MESSAGE = "Another one-brain command took over set-up. Run the command again.";
export const NO_SETUP_MESSAGE = "There is no local setup yet. Run: one-brain setup";
const NEWER_CONFIG_MESSAGE = "This config was written by a newer one-brain. Update one-brain and try again.";
const CONFIG_VERSION = 1;

const VECTORS_BY: Record<SearchMode, string> = {
  text: "deterministic",
  local: "local:Xenova/all-MiniLM-L6-v2",
  openai: "openai:text-embedding-3-small",
};

export const SEARCH_MODE_LABELS: Record<SearchMode, string> = {
  text: "Text",
  local: "By meaning, built-in model",
  openai: "By meaning, OpenAI key",
};

type LockTiming = { stale?: number; update?: number };

export function homeDir(): string {
  return process.env.ONE_BRAIN_HOME ?? join(homedir(), ".one-brain");
}

export const paths = {
  config: () => join(homeDir(), "config.json"),
  pg0Bin: () => join(homeDir(), "bin", "pg0"),
  pg0Home: () => join(homeDir(), "pg0"),
  models: () => join(homeDir(), "models"),
  prismaRuntime: () => join(homeDir(), "runtime", "prisma"),
  embedRuntime: () => join(homeDir(), "runtime", "embed"),
  logs: () => join(homeDir(), "logs"),
  lock: () => join(homeDir(), "setup.lock"),
  serverPid: () => join(homeDir(), "server.pid"),
};

function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  return dir;
}

export function ensureHome(): string {
  return ensurePrivateDir(homeDir());
}

export function ensureLogs(): string {
  ensureHome();
  return ensurePrivateDir(paths.logs());
}

export function vectorsByFor(mode: SearchMode): string {
  return VECTORS_BY[mode];
}

function configVersion(value: unknown): unknown {
  return typeof value === "object" && value !== null && "version" in value ? value.version : undefined;
}

function isLocalConfig(value: unknown): value is LocalConfig {
  return configVersion(value) === CONFIG_VERSION;
}

function isNewerConfig(value: unknown): boolean {
  const version = configVersion(value);
  return typeof version === "number" && version > CONFIG_VERSION;
}

function damagedConfigMessage(): string {
  return `The config file at ${paths.config()} cannot be read. It holds your database password, so deleting it alone will not help. Fix the file, or remove the whole folder ${homeDir()} to start again. Removing the folder deletes your records.`;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function readConfig(): LocalConfig | null {
  let raw: string;
  try {
    raw = readFileSync(paths.config(), "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(damagedConfigMessage());
  }
  if (isLocalConfig(parsed)) return parsed;
  if (isNewerConfig(parsed)) throw new Error(NEWER_CONFIG_MESSAGE);
  throw new Error(damagedConfigMessage());
}

export function writeConfig(config: LocalConfig): void {
  ensureHome();
  const temp = `${paths.config()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2), { mode: PRIVATE_FILE_MODE });
    renameSync(temp, paths.config());
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

async function acquire(timing: LockTiming, onCompromised: () => void): Promise<() => Promise<void>> {
  for (;;) {
    try {
      return await lock(homeDir(), {
        lockfilePath: paths.lock(),
        realpath: false,
        stale: timing.stale ?? LOCK_STALE_MS,
        update: timing.update ?? LOCK_UPDATE_MS,
        onCompromised,
      });
    } catch (error) {
      if (!hasCode(error, "ELOCKED")) throw error;
    }
    await sleep(LOCK_RETRY_MS);
  }
}

export async function withLock<T>(run: () => Promise<T>, timing: LockTiming = {}): Promise<T> {
  ensureHome();
  let compromised = false;
  const release = await acquire(timing, () => {
    compromised = true;
  });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (!compromised) await release();
    throw error;
  }
  if (compromised) throw new Error(TOOK_OVER_MESSAGE);
  await release();
  return result;
}
