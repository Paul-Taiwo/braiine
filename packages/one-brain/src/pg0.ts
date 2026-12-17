import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ensureHome, paths } from "./home.js";
import { PG0_SHA256 } from "./pg0-checksums.js";

export const PG0_VERSION = "v0.18.1";

const INSTANCE_NAME = "local";
const LOOPBACK = "127.0.0.1";
export const DATABASE_USER = "onebrain";
export const DATABASE_NAME = "onebrain";
const DOWNLOAD_IDLE_MS = 30_000;
const BIN_MODE = 0o755;
const DOWNLOAD_FAILED = "Could not download the database program. Check your connection and run one-brain again.";
const CHECKSUM_FAILED = "The pg0 download did not match its checksum. Nothing was installed.";

const run = promisify(execFile);

const ASSETS: Record<string, string> = {
  "darwin/arm64": "pg0-darwin-aarch64",
  "darwin/x64": "pg0-darwin-x86_64",
  "linux/x64": "pg0-linux-x86_64",
  "linux/arm64": "pg0-linux-aarch64",
};

export function pg0AssetName(platform: NodeJS.Platform, arch: string, libc: "gnu" | "musl"): string {
  const name = ASSETS[`${platform}/${arch}`];
  if (!name) throw new Error(`The database program is not available for ${platform} on ${arch}.`);
  return platform === "linux" ? `${name}-${libc}` : name;
}

export function detectLibc(): "gnu" | "musl" {
  const report = process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } };
  return report.header.glibcVersionRuntime === undefined ? "musl" : "gnu";
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function download(url: string, file: string, idleMs: number): Promise<void> {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), idleMs);
  const stillAlive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleMs);
  };
  async function* watched(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      stillAlive();
      yield chunk;
    }
  }
  try {
    const response = await fetch(url, { redirect: "follow", signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`Unexpected status ${response.status}`);
    stillAlive();
    await pipeline(watched(response.body), createWriteStream(file));
  } finally {
    clearTimeout(timer);
  }
}

export async function ensurePg0(
  baseUrl = `https://github.com/hindsightai/pg0/releases/download/${PG0_VERSION}`,
  checksums: Record<string, string> = PG0_SHA256,
  idleMs = DOWNLOAD_IDLE_MS,
): Promise<string> {
  const bin = paths.pg0Bin();
  if (existsSync(bin)) return bin;
  const asset = pg0AssetName(process.platform, process.arch, detectLibc());
  const partial = `${bin}.download`;
  ensureHome();
  mkdirSync(dirname(bin), { recursive: true });
  rmSync(partial, { force: true });
  try {
    try {
      await download(`${baseUrl}/${asset}`, partial, idleMs);
    } catch (error) {
      throw new Error(DOWNLOAD_FAILED, { cause: error });
    }
    if ((await sha256Of(partial)) !== checksums[asset]) throw new Error(CHECKSUM_FAILED);
    chmodSync(partial, BIN_MODE);
    renameSync(partial, bin);
  } finally {
    rmSync(partial, { force: true });
  }
  return bin;
}

function pg0Env(): NodeJS.ProcessEnv {
  return { ...process.env, PG0_HOME: paths.pg0Home() };
}

type Pg0Info = { running: boolean; port?: number };

function isPg0Info(value: unknown): value is Pg0Info {
  return typeof value === "object" && value !== null && "running" in value && typeof value.running === "boolean";
}

async function readInfo(): Promise<Pg0Info> {
  const { stdout } = await run(paths.pg0Bin(), ["info", "--name", INSTANCE_NAME, "-o", "json"], { env: pg0Env() });
  const info: unknown = JSON.parse(stdout);
  if (!isPg0Info(info)) throw new Error("pg0 gave an answer this version does not understand.");
  return info;
}

export async function startPg0(port: number, password: string): Promise<void> {
  const info = await readInfo();
  if (info.running) {
    if (info.port === port) return;
    throw new Error(`The database is already running on port ${info.port}, not ${port}.`);
  }
  const args = [
    "start",
    "--name", INSTANCE_NAME,
    "--port", String(port),
    "--username", DATABASE_USER,
    "--database", DATABASE_NAME,
  ];
  await run(paths.pg0Bin(), args, { env: { ...pg0Env(), PG0_PASSWORD: password } });
}

export async function stopPg0(): Promise<void> {
  if (!(await readInfo()).running) return;
  await run(paths.pg0Bin(), ["stop", "--name", INSTANCE_NAME], { env: pg0Env() });
}

export async function pg0Running(): Promise<boolean> {
  try {
    return (await readInfo()).running;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export async function canBind(port: number): Promise<boolean> {
  const probe = createServer();
  const bound = await new Promise<boolean>((resolve) => {
    probe.once("error", () => resolve(false));
    probe.listen(port, LOOPBACK, () => resolve(true));
  });
  if (bound) await new Promise((resolve) => probe.close(resolve));
  return bound;
}

export async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, LOOPBACK, resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === "string") throw new Error("Could not find a free port.");
  return address.port;
}
