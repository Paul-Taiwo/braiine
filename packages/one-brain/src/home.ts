import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
const RETIRED_SERVER_FIELD = "server";
const SOCKET_FILE = "server.sock";
const LINK_PROBE_FILE = "link-probe.sock";
const MAX_SOCKET_PATH_BYTES = 103;
const BIND_SUFFIX = ".s";
const BIND_NAME = /^[1-9]\d*\.s$/;
export const MAX_PID = 2_147_483_647;
const GROUP_AND_OTHER_BITS = 0o077;
const GROUP_AND_OTHER_WRITE = 0o022;
const STICKY_BIT = 0o1000;
const ROOT_UID = 0;
const NO_FOLDER_THERE = ["ENOENT", "ENOTDIR", "EACCES", "ELOOP", "EINVAL"];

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

export class HomeRefusedError extends Error {}

let checkedHome: { given: string; real: string } | null = null;

function givenHome(): string {
  return process.env.ONE_BRAIN_HOME || join(homedir(), ".one-brain");
}

export function homeDir(): string {
  const given = givenHome();
  if (checkedHome?.given === given) return checkedHome.real;
  const home = resolve(given);
  try {
    const real = checkedRealHome(home);
    checkedHome = { given, real };
    return real;
  } catch (error) {
    if (error instanceof HomeRefusedError || !isSystemError(error)) throw error;
    throw new HomeRefusedError(`One Brain cannot make or check its folder ${home}. The system says: ${error.message}`, { cause: error });
  }
}

function checkedRealHome(home: string): string {
  const nearest = nearestEntry(home);
  try {
    if (nearest !== home) createHome(home, nearest);
    const real = realpathSync(home);
    checkHome(real);
    return real;
  } catch (error) {
    if (!isNoFolder(error)) throw error;
    throw new HomeRefusedError(
      nearest === home
        ? `The One Brain folder ${home} does not lead to a folder you can open, so set ONE_BRAIN_HOME to a folder of your own.`
        : `One Brain cannot make its folder inside ${nearest}, so set ONE_BRAIN_HOME to a folder of your own.`,
      { cause: error },
    );
  }
}

function isSystemError(error: unknown): error is Error {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

function isNoFolder(error: unknown): boolean {
  return NO_FOLDER_THERE.some((code) => hasCode(error, code));
}

function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (isNoFolder(error)) return false;
    throw error;
  }
}

function nearestEntry(path: string): string {
  let entry = path;
  while (!isThere(entry)) entry = dirname(entry);
  return entry;
}

function createHome(home: string, nearest: string): void {
  const me = userInfo().uid;
  const real = realpathSync(nearest);
  checkFolderAndParents(real, me);
  checkSocketLength(join(real, relative(nearest, home)));
  if (dirname(home) !== nearest) mkdirSync(dirname(home), { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    mkdirSync(home, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  checkOwnPrivateFolder(home, me);
}

function othersCanChange(folder: string, me: number): boolean {
  const stats = lstatSync(folder);
  const openToOthers = (stats.mode & GROUP_AND_OTHER_WRITE) !== 0 && (stats.mode & STICKY_BIT) === 0;
  return (stats.uid !== me && stats.uid !== ROOT_UID) || openToOthers;
}

function checkFolderAndParents(start: string, me: number): void {
  for (let folder = start; ; folder = dirname(folder)) {
    if (othersCanChange(folder, me)) {
      throw new HomeRefusedError(`Other users can change the folder ${folder} that holds the One Brain folder, so set ONE_BRAIN_HOME to a folder outside it.`);
    }
    if (folder === dirname(folder)) return;
  }
}

function checkSocketLength(home: string): void {
  const longest = Math.max(Buffer.byteLength(join(home, SOCKET_FILE)), Buffer.byteLength(join(home, `${MAX_PID}${BIND_SUFFIX}`)));
  if (longest > MAX_SOCKET_PATH_BYTES) {
    throw new HomeRefusedError(`The socket paths in ${home} would be longer than ${MAX_SOCKET_PATH_BYTES} bytes, so set ONE_BRAIN_HOME to a shorter folder.`);
  }
}

function checkOwnPrivateFolder(home: string, me: number): void {
  const folder = lstatSync(home);
  if (!folder.isDirectory() || folder.uid !== me) {
    throw new HomeRefusedError(`The One Brain folder ${home} is not a folder of yours, so choose one of your own with ONE_BRAIN_HOME.`);
  }
  if ((folder.mode & GROUP_AND_OTHER_BITS) !== 0) {
    throw new HomeRefusedError(`The One Brain folder ${home} must be private to you, so run: chmod 700 ${home}`);
  }
}

function checkHome(home: string): void {
  const me = userInfo().uid;
  checkOwnPrivateFolder(home, me);
  checkFolderAndParents(dirname(home), me);
  checkSocketLength(home);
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
  serverSocket: () => join(homeDir(), SOCKET_FILE),
  linkProbe: () => join(homeDir(), LINK_PROBE_FILE),
  bindName: (pid: number) => join(homeDir(), `${pid}${BIND_SUFFIX}`),
  bindNames: () => readdirSync(homeDir()).filter((name) => BIND_NAME.test(name)).map((name) => join(homeDir(), name)),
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

function withoutRetiredFields(config: LocalConfig): LocalConfig {
  const kept = { ...config };
  Reflect.deleteProperty(kept, RETIRED_SERVER_FIELD);
  return kept;
}

export function writeConfig(config: LocalConfig): void {
  ensureHome();
  const temp = `${paths.config()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(withoutRetiredFields(config), null, 2), { mode: PRIVATE_FILE_MODE });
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
