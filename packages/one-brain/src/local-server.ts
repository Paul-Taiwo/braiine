import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { applyEnv, buildEnv, embedToken, watchConfig } from "./env.js";
import { handleEmbed } from "./embed-route.js";
import { logLine } from "./error-log.js";
import { ensureHome, ensureLogs, paths, PRIVATE_FILE_MODE, readConfig, withLock, writeConfig, type LocalConfig } from "./home.js";
import { canBind, findFreePort } from "./pg0.js";

const LOOPBACK = "127.0.0.1";
const SERVER_NAME = "one-brain-mcp";
const QUEUE_INTERVAL_MS = 250;
const QUEUE_BATCH = 256;
const HEALTH_TIMEOUT_MS = 1000;
const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5000;
const POLL_MS = 100;
const CREDENTIALS_PREFIX = "credentials-";
const LOCAL_URL_PREFIX = `http://${LOOPBACK}:`;
const MCP_URL_LINE = /^MCP_URL=(.*?)(\r?)$/;
const PLAIN_PID = /^[1-9]\d*$/;
const MAX_PID = 2_147_483_647;
const NOT_STOPPED_MESSAGE = "The local server could not be stopped.";
const STILL_RUNNING_MESSAGE = "The local server did not stop within 5 seconds.";
const NO_SCRIPT_MESSAGE = "Cannot start the local server in the background: this process has no script path.";

const SERVER_LOG = "server.log";

function logFile(): string {
  return join(paths.logs(), SERVER_LOG);
}

function logQueueFailure(error: unknown): void {
  logLine(SERVER_LOG, `queue run failed: ${error instanceof Error ? error.message : String(error)}`);
}

function logEmbedFailure(error: unknown): void {
  logLine(SERVER_LOG, `embed request failed: ${error instanceof Error ? error.message : String(error)}`);
}

type DrainVectorOutbox = typeof import("@one-brain/continuity-writes").drainVectorOutbox;

type QueueTimer = { stop: () => Promise<void> };

const queueTimers = new WeakMap<Server, QueueTimer>();

function startQueueTimer(tenantId: string, drainVectorOutbox: DrainVectorOutbox): QueueTimer {
  let current: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (current) return;
    current = drainVectorOutbox({ tenantId, maxJobs: QUEUE_BATCH })
      .then(() => undefined)
      .finally(() => {
        current = null;
      })
      .catch(logQueueFailure);
  }, QUEUE_INTERVAL_MS);
  return {
    stop: async () => {
      clearInterval(timer);
      await current;
    },
  };
}

function isPidRequest(url: string | undefined): boolean {
  return url === "/pid";
}

function isEmbedRequest(url: string | undefined): boolean {
  return url === "/embed";
}

export async function startLocalServer(port: number, tenantId: string, token: string): Promise<Server> {
  const { createHttpApp } = await import("@one-brain/mcp-server/http");
  const { drainVectorOutbox } = await import("@one-brain/continuity-writes");
  const app = createHttpApp({ hookTokenOnly: true });
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = createHttpServer((request, response) => {
      if (isPidRequest(request.url)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ pid: process.pid }));
        return;
      }
      if (isEmbedRequest(request.url)) {
        handleEmbed(request, response, token).catch(logEmbedFailure);
        return;
      }
      app(request, response);
    });
    listener.once("error", reject);
    listener.listen(port, LOOPBACK, () => resolve(listener));
  });
  const queue = startQueueTimer(tenantId, drainVectorOutbox);
  queueTimers.set(server, queue);
  server.once("close", () => void queue.stop());
  return server;
}

export async function closeLocalServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await queueTimers.get(server)?.stop();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function serve(config: LocalConfig): Promise<Server> {
  applyEnv(config);
  watchConfig();
  const server = await startLocalServer(config.server.port, config.tenantId, embedToken(config.database.password));
  ensureHome();
  writeFileSync(paths.serverPid(), String(process.pid), { mode: PRIVATE_FILE_MODE });
  server.once("close", () => rmSync(paths.serverPid(), { force: true }));
  return server;
}

export async function serverRunning(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${LOOPBACK}:${port}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    const body: unknown = await response.json();
    return response.ok && typeof body === "object" && body !== null && "ok" in body && body.ok === true && "name" in body && body.name === SERVER_NAME;
  } catch {
    return false;
  }
}

function credentialsDir(): string {
  return join(homedir(), ".config", "onebrain");
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function rewriteHookCredentials(fromUrl: string, toUrl: string): number {
  let dir: string[];
  try {
    dir = readdirSync(credentialsDir());
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
  let changed = 0;
  for (const name of dir.filter((entry) => entry.startsWith(CREDENTIALS_PREFIX))) {
    const file = join(credentialsDir(), name);
    const lines = readFileSync(file, "utf8").split("\n");
    const index = lines.findIndex((line) => MCP_URL_LINE.exec(line)?.[1] === fromUrl);
    if (index === -1) continue;
    const ending = MCP_URL_LINE.exec(lines[index] ?? "")?.[2] ?? "";
    lines[index] = `MCP_URL=${toUrl}${ending}`;
    const temp = `${file}.tmp`;
    try {
      writeFileSync(temp, lines.join("\n"), { mode: statSync(file).mode & 0o777 });
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    changed += 1;
  }
  return changed;
}

function launchDetached(config: LocalConfig): void {
  const entry = process.argv[1];
  if (!entry) throw new Error(NO_SCRIPT_MESSAGE);
  const log = openSync(join(ensureLogs(), SERVER_LOG), "a", PRIVATE_FILE_MODE);
  try {
    const child = spawn(process.execPath, [entry, "serve"], {
      detached: true,
      stdio: ["ignore", log, log],
      env: buildEnv(config, process.env),
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

function localMcpUrl(port: number): string {
  return `${LOCAL_URL_PREFIX}${port}/mcp`;
}

export function ensureServer(
  config: LocalConfig,
  launch: (config: LocalConfig) => void | Promise<void> = launchDetached,
): Promise<LocalConfig> {
  return withLock(async () => {
    let current = readConfig() ?? config;
    if (await serverRunning(current.server.port)) return current;
    if (!(await canBind(current.server.port))) {
      if (await ownServerOn(current.server.port)) {
        await waitUntilRunning(current.server.port);
        return current;
      }
      const from = localMcpUrl(current.server.port);
      current = { ...current, server: { port: await findFreePort() } };
      writeConfig(current);
      rewriteHookCredentials(from, localMcpUrl(current.server.port));
    }
    await launch(current);
    await waitUntilRunning(current.server.port);
    return current;
  });
}

async function waitUntilRunning(port: number): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (!(await serverRunning(port))) {
    if (Date.now() > deadline) throw new Error(`The local server did not start. See ${logFile()}.`);
    await sleep(POLL_MS);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function ownServerOn(port: number): Promise<boolean> {
  const pid = readPid();
  return pid !== null && (await serverPidOn(port)) === pid && isAlive(pid);
}

function readPid(): number | null {
  let text: string;
  try {
    text = readFileSync(paths.serverPid(), "utf8").trim();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const pid = PLAIN_PID.test(text) ? Number(text) : null;
  return pid !== null && pid <= MAX_PID ? pid : null;
}

async function serverPidOn(port: number): Promise<number | null> {
  try {
    const response = await fetch(`http://${LOOPBACK}:${port}/pid`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    const body: unknown = await response.json();
    return response.ok && typeof body === "object" && body !== null && "pid" in body && typeof body.pid === "number" ? body.pid : null;
  } catch {
    return null;
  }
}

export async function stopServer(): Promise<void> {
  const config = readConfig();
  const pid = readPid();
  if (!config || pid === null) return;
  const { port } = config.server;
  if ((await serverPidOn(port)) !== pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw new Error(NOT_STOPPED_MESSAGE, { cause: error });
    }
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (await serverRunning(port)) {
    if (Date.now() > deadline) throw new Error(STILL_RUNNING_MESSAGE);
    await sleep(POLL_MS);
  }
  rmSync(paths.serverPid(), { force: true });
}
