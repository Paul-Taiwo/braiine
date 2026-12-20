import { spawn } from "node:child_process";
import { closeSync, linkSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { applyEnv, buildEnv, watchConfig } from "./env.js";
import { handleEmbed } from "./embed-route.js";
import { logLine } from "./error-log.js";
import { ensureHome, ensureLogs, HomeRefusedError, homeDir, MAX_PID, paths, PRIVATE_FILE_MODE, readConfig, withLock, type LocalConfig } from "./home.js";

const SERVER_NAME = "one-brain-mcp";
const QUEUE_INTERVAL_MS = 250;
const QUEUE_BATCH = 256;
const HEALTH_TIMEOUT_MS = 1000;
const START_TIMEOUT_MS = 15_000;
const LIVE_PID_WAIT_MS = 5000;
const STOP_TIMEOUT_MS = 5000;
const POLL_MS = 100;
const PLAIN_PID = /^[1-9]\d*$/;
const PID_PATH = "/pid";
const NOTHING_LISTENING = ["ECONNREFUSED", "ENOENT"];
const NO_HARD_LINKS = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"];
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

function codeOf(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

type DrainVectorOutbox = typeof import("@one-brain/continuity-writes").drainVectorOutbox;

function startQueueTimer(tenantId: string, drainVectorOutbox: DrainVectorOutbox): () => void {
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
  return () => clearInterval(timer);
}

function removerOf(socket: string): () => void {
  const { dev, ino } = statSync(socket);
  return () => {
    const now = statSync(socket, { throwIfNoEntry: false });
    if (now !== undefined && now.dev === dev && now.ino === ino) rmSync(socket);
  };
}

function publish(bound: string, socket: string): void {
  try {
    linkSync(bound, socket);
  } catch (error) {
    if (!NO_HARD_LINKS.includes(String(codeOf(error)))) throw error;
    throw new HomeRefusedError(
      `The One Brain folder ${homeDir()} is on a file system that cannot hard-link its socket, so set ONE_BRAIN_HOME to a folder on a local disk.`,
      { cause: error },
    );
  }
  rmSync(bound);
}

async function checkHardLinks(): Promise<void> {
  const bound = paths.bindName(process.pid);
  const linked = paths.linkProbe();
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(bound, resolve);
  });
  try {
    rmSync(linked, { force: true });
    publish(bound, linked);
    rmSync(linked);
  } finally {
    probe.close();
  }
}

export async function startLocalServer(tenantId: string): Promise<() => void> {
  ensureHome();
  const socket = paths.serverSocket();
  const bound = paths.bindName(process.pid);
  rmSync(bound, { force: true });
  const { createHttpApp } = await import("@one-brain/mcp-server/http");
  const { drainVectorOutbox } = await import("@one-brain/continuity-writes");
  const app = createHttpApp({ hookTokenOnly: true });
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = createHttpServer((incoming, response) => {
      if (incoming.url === PID_PATH) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ pid: process.pid }));
        return;
      }
      if (incoming.url === "/embed") {
        handleEmbed(incoming, response).catch(logEmbedFailure);
        return;
      }
      app(incoming, response);
    });
    listener.once("error", reject);
    listener.listen(bound, () => resolve(listener));
  });
  try {
    publish(bound, socket);
  } catch (error) {
    server.close();
    throw error;
  }
  const removeSocket = removerOf(socket);
  const stopQueue = startQueueTimer(tenantId, drainVectorOutbox);
  return () => {
    stopQueue();
    server.close();
    server.closeAllConnections();
    removeSocket();
  };
}

export async function serve(config: LocalConfig): Promise<void> {
  applyEnv(config);
  watchConfig();
  const stop = await startLocalServer(config.tenantId);
  writeFileSync(paths.serverPid(), String(process.pid), { mode: PRIVATE_FILE_MODE });
  process.once("SIGTERM", () => {
    stop();
    if (readPid() === process.pid) rmSync(paths.serverPid(), { force: true });
    process.exit(0);
  });
}

async function askServer(path: string): Promise<unknown> {
  const socket = paths.serverSocket();
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request({ socketPath: socket, path, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }, resolve).once("error", reject).end();
    });
    if (response.statusCode === 200) return await json(response);
    response.resume();
    return null;
  } catch {
    return null;
  }
}

export async function serverRunning(): Promise<boolean> {
  const body = await askServer("/healthz");
  return typeof body === "object" && body !== null && "ok" in body && body.ok === true && "name" in body && body.name === SERVER_NAME;
}

async function pidOnSocket(): Promise<number | null> {
  const body = await askServer(PID_PATH);
  return typeof body === "object" && body !== null && "pid" in body && typeof body.pid === "number" ? body.pid : null;
}

function socketAccepts(socket: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error) => (NOTHING_LISTENING.includes(String(codeOf(error))) ? resolve(false) : reject(error)));
  });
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

export function ensureServer(
  config: LocalConfig,
  launch: (config: LocalConfig) => void | Promise<void> = launchDetached,
): Promise<LocalConfig> {
  return withLock(async () => {
    const current = readConfig() ?? config;
    if (await serverRunning()) return current;
    const socket = paths.serverSocket();
    if (!(await socketAccepts(socket))) {
      if (pidAlive(readPid()) && (await answersWithin(LIVE_PID_WAIT_MS))) return current;
      for (const leftover of paths.bindNames()) rmSync(leftover, { force: true });
      rmSync(socket, { force: true });
      await checkHardLinks();
      await launch(current);
    }
    if (!(await answersWithin(START_TIMEOUT_MS))) throw new Error(`The local server did not start. See ${logFile()}.`);
    return current;
  });
}

async function answersWithin(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await serverRunning())) {
    if (Date.now() > deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

function readPid(): number | null {
  let text: string;
  try {
    text = readFileSync(paths.serverPid(), "utf8").trim();
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
  const pid = PLAIN_PID.test(text) ? Number(text) : null;
  return pid !== null && pid <= MAX_PID ? pid : null;
}

function pidAlive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (codeOf(error) === "EPERM") return true;
    if (codeOf(error) === "ESRCH") return false;
    throw error;
  }
}

export async function stopServer(): Promise<void> {
  const pid = readPid();
  if (pid === null) return;
  if ((await pidOnSocket()) !== pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (codeOf(error) !== "ESRCH") throw new Error(NOT_STOPPED_MESSAGE, { cause: error });
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (await serverRunning()) {
    if (Date.now() > deadline) throw new Error(STILL_RUNNING_MESSAGE);
    await sleep(POLL_MS);
  }
  rmSync(paths.serverPid(), { force: true });
}
