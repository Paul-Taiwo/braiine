import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeDecisionForPrincipal } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { issueHookToken } from "@one-brain/mcp-server/hook-auth";
import { ensureIdentity } from "./database.js";
import { ensureHome, HomeRefusedError, homeDir, paths, readConfig, vectorsByFor, writeConfig, type LocalConfig } from "./home.js";
import { ensureServer, serverRunning, startLocalServer, stopServer } from "./local-server.js";
import { askSocket, leaveStaleSocket, listenAsServer, type SocketRequest } from "./test-support.js";

const mockUserInfo = vi.hoisted(() => vi.fn());
const mockLink = vi.hoisted(() => vi.fn());
const mockCreateServer = vi.hoisted(() => vi.fn<() => Server>());
const mockDrain = vi.hoisted(() => vi.fn<typeof import("@one-brain/continuity-writes").drainVectorOutbox>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  mockLink.mockImplementation(actual.linkSync);
  return { ...actual, linkSync: mockLink };
});

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  mockCreateServer.mockImplementation(actual.createServer);
  return { ...actual, createServer: mockCreateServer };
});

vi.mock("@one-brain/continuity-writes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@one-brain/continuity-writes")>();
  mockDrain.mockImplementation(actual.drainVectorOutbox);
  return { ...actual, drainVectorOutbox: mockDrain };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  mockUserInfo.mockImplementation(actual.userInfo);
  return { ...actual, userInfo: mockUserInfo };
});

const DATABASE_PASSWORD = "x";
const CREDENTIALS_MODE = 0o600;
const PERMISSION_BITS = 0o777;
const PRIVATE_DIR_MODE = 0o700;
const WAIT_STEP_MS = 100;
const SLOW_HEALTH_MS = 2000;
const SOCKET_LIMIT_BYTES = 103;
const LONGEST_BIND_NAME = "/2147483647.s";
const LIVE_PID_WAIT_MS = 5000;
const DEATH_POLL_MS = 1000;
const START_LIMIT_MS = 15_000;
const BIND_NAME = /^\d+\.s$/;
const OPEN_MODES = [0o750, 0o705, 0o770, 0o777];
const PRIVATE_FIX = "chmod 700";
const OWN_FOLDER_FIX = "ONE_BRAIN_HOME";
const STOP_LIMIT_MS = 5000;
const OPEN_PARENT_MODE = 0o777;
const STICKY_OPEN_PARENT_MODE = 0o1777;

const created: { userId: string; tenantId: string }[] = [];
const servers: Server[] = [];
const stops: (() => void)[] = [];
const children: number[] = [];
let tmp = "";
let saved: NodeJS.ProcessEnv;
let savedArgv: string[] = [];

function localConfig(): LocalConfig {
  const ids = { userId: randomUUID(), tenantId: randomUUID() };
  created.push(ids);
  return {
    version: 1,
    email: `${ids.userId}@example.test`,
    ...ids,
    search: { mode: "text", vectorsBy: vectorsByFor("text"), generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: DATABASE_PASSWORD },
    migratedWith: null,
  };
}

function ask(path: string, options: SocketRequest = {}) {
  return askSocket(paths.serverSocket(), path, options);
}

async function listen(tenantId: string = randomUUID()): Promise<() => void> {
  const stop = await startLocalServer(tenantId);
  stops.push(stop);
  return stop;
}

async function stopServers(): Promise<void> {
  for (const stop of stops.splice(0)) stop();
  await Promise.allSettled(mockDrain.mock.results.map((result) => result.value));
  await nextTurn();
  mockDrain.mockClear();
}

function listenerAddresses(): unknown[] {
  return mockCreateServer.mock.results.map((result) => (result.type === "return" ? result.value.address() : result.type));
}

async function deleteTenantRows(tenantId: string): Promise<void> {
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`
    select table_name from information_schema.columns
    where table_schema = 'public' and column_name = 'tenant_id'`;
  let pending = tables.map((row) => row.table_name);
  while (pending.length > 0) {
    const blocked: string[] = [];
    for (const table of pending) {
      try {
        await prisma.$executeRawUnsafe(`delete from "${table}" where tenant_id = $1`, tenantId);
      } catch {
        blocked.push(table);
      }
    }
    if (blocked.length === pending.length) throw new Error(`cannot delete rows from ${blocked.join(", ")}`);
    pending = blocked;
  }
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  return check();
}

async function writeOneDecision(local: LocalConfig): Promise<void> {
  await writeDecisionForPrincipal(
    {
      id: `decision-${randomUUID()}`,
      tenantId: local.tenantId,
      title: "Use the queue",
      status: "accepted",
      operationId: randomUUID(),
      scope: { scopeType: "org", scopeId: local.tenantId },
    },
    { kind: "user", userId: local.userId },
  );
}

function startStandIn(name: string, extra: string): number {
  const script = standIn(
    name,
    `${HEALTH_SERVER}
${extra}
server.listen(socket, () => fs.writeFileSync(${JSON.stringify(paths.serverPid())}, String(process.pid)));
`,
  );
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ONE_BRAIN_MCP_URL: `unix:${paths.serverSocket()}` },
    stdio: "ignore",
  });
  if (child.pid === undefined) throw new Error("no pid");
  children.push(child.pid);
  return child.pid;
}

function startBystander(): number {
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  if (bystander.pid === undefined) throw new Error("no pid");
  children.push(bystander.pid);
  return bystander.pid;
}

async function launchHere(config: LocalConfig): Promise<void> {
  await listen(config.tenantId);
  writeFileSync(paths.serverPid(), String(process.pid));
}

function standIn(name: string, body: string): string {
  const file = join(tmp, name);
  writeFileSync(file, body);
  return file;
}

function homeWithLongestPathOf(bytes: number): string {
  const real = realpathSync(tmp);
  return join(real, "h".repeat(bytes - LONGEST_BIND_NAME.length - real.length - 1));
}

function bindNames(): string[] {
  return readdirSync(homeDir()).filter((name) => BIND_NAME.test(name));
}

function leaveBindName(): void {
  const script = `require("node:net").createServer().listen(require("node:path").join(${JSON.stringify(homeDir())}, process.pid + ".s"), () => process.kill(process.pid, "SIGKILL"));`;
  spawnSync(process.execPath, ["-e", script], { stdio: "ignore" });
}

function privateFolder(name: string, mode: number = PRIVATE_DIR_MODE): string {
  const folder = join(tmp, name);
  mkdirSync(folder, { mode: PRIVATE_DIR_MODE });
  chmodSync(folder, mode);
  return folder;
}

function linkFailure(code: string): () => never {
  return () => {
    throw Object.assign(new Error(`link failed with ${code}`), { code });
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function heldQueueServe(marker: string, preamble: string = ""): string {
  const stub = `import { writeFileSync } from "node:fs"; export function drainVectorOutbox() { writeFileSync(${JSON.stringify(marker)}, ""); return new Promise(() => setInterval(() => {}, 1000)); }`;
  const server = pathToFileURL(join(__dirname, "local-server.ts")).href;
  const hooks = `export async function resolve(specifier, context, next) { return specifier === "@one-brain/continuity-writes" && context.parentURL === ${JSON.stringify(server)} ? { url: ${JSON.stringify(dataUrl(stub))}, shortCircuit: true } : next(specifier, context); }`;
  return standIn("serve-held.mjs", `import { register } from "node:module";
${preamble}
register(${JSON.stringify(dataUrl(hooks))});
const { serve } = await import(${JSON.stringify(server)});
await serve(JSON.parse(process.env.SERVE_CONFIG));
`);
}

function pidFileVanishesOnceRead(): string {
  return `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  const content = read(path, ...rest);
  if (path === ${JSON.stringify(paths.serverPid())}) fs.rmSync(path);
  return content;
};
syncBuiltinESMExports();`;
}

function dataUrl(source: string): string {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

const HEALTH_SERVER = `
const http = require("node:http");
const fs = require("node:fs");
const socket = process.env.ONE_BRAIN_MCP_URL.slice("unix:".length);
function answer(req) {
  return req.url === "/pid" ? { pid: process.pid } : { ok: true, name: "one-brain-mcp" };
}
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(answer(req)));
});
`;

beforeEach(() => {
  saved = { ...process.env };
  savedArgv = [...process.argv];
  tmp = mkdtempSync(join(tmpdir(), "ob-ls-"));
  process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
  process.env.HOME = tmp;
  process.env.EMBEDDING_PROVIDER = "deterministic";
  delete process.env.JWT_SECRET;
  ensureHome();
});

afterEach(async () => {
  try {
    for (const pid of children.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    await stopServers();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    for (const { userId, tenantId } of created.splice(0)) {
      await deleteTenantRows(tenantId);
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...savedArgv);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(tmp, { recursive: true, force: true });
  }
});

describe("the local server", () => {
  it("answers health on the socket in the home folder and opens no TCP port", async () => {
    mockCreateServer.mockClear();
    await listen();
    expect(listenerAddresses()).toEqual([paths.bindName(process.pid)]);
    expect(paths.serverSocket()).toBe(join(realpathSync(homeDir()), "server.sock"));
    expect(statSync(paths.serverSocket()).isSocket()).toBe(true);
    const health = await ask("/healthz");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, name: "one-brain-mcp" });
    expect(await serverRunning()).toBe(true);
  });

  it("refuses to listen in a home folder that other users can open", async () => {
    for (const mode of OPEN_MODES) {
      const home = privateFolder(`open-${mode.toString(8)}`, mode);
      process.env.ONE_BRAIN_HOME = home;
      await expect(startLocalServer(randomUUID()), mode.toString(8)).rejects.toThrow(PRIVATE_FIX);
      expect(readdirSync(home)).toEqual([]);
    }
  });

  it("does not trust a live socket in a home folder that other users can open", async () => {
    servers.push(await listenAsServer(process.pid));
    const home = homeDir();
    for (const mode of OPEN_MODES) {
      chmodSync(home, mode);
      process.env.ONE_BRAIN_HOME = join(tmp, `link-${mode.toString(8)}`);
      symlinkSync(home, process.env.ONE_BRAIN_HOME);
      await expect(serverRunning(), mode.toString(8)).rejects.toThrow(PRIVATE_FIX);
    }
  });

  it("refuses a home folder that belongs to another account, on the server and the client", async () => {
    const me = userInfo();
    const home = privateFolder("theirs");
    process.env.ONE_BRAIN_HOME = home;
    mockUserInfo.mockReturnValueOnce({ ...me, uid: me.uid + 1 });
    const refusal = startLocalServer(randomUUID());
    await expect(refusal).rejects.toThrow(OWN_FOLDER_FIX);
    await expect(refusal).rejects.not.toThrow(PRIVATE_FIX);
    expect(readdirSync(home)).toEqual([]);
    servers.push(await listenAsServer(process.pid));
    process.env.ONE_BRAIN_HOME = join(tmp, "link-theirs");
    symlinkSync(home, process.env.ONE_BRAIN_HOME);
    mockUserInfo.mockReturnValueOnce({ ...me, uid: me.uid + 1 });
    await expect(serverRunning()).rejects.toThrow(OWN_FOLDER_FIX);
  });

  it("refuses a home that is a symlink to a folder other users can open, and uses the real path of a private one", async () => {
    const loose = join(tmp, "loose");
    mkdirSync(loose, { mode: 0o700 });
    chmodSync(loose, 0o755);
    process.env.ONE_BRAIN_HOME = join(tmp, "link-loose");
    symlinkSync(loose, process.env.ONE_BRAIN_HOME);
    await expect(startLocalServer(randomUUID())).rejects.toThrow(loose);
    expect(existsSync(join(loose, "server.sock"))).toBe(false);
    const target = join(tmp, "private");
    mkdirSync(target, { mode: 0o700 });
    process.env.ONE_BRAIN_HOME = join(tmp, "link-private");
    symlinkSync(target, process.env.ONE_BRAIN_HOME);
    await listen();
    expect(paths.serverSocket()).toBe(join(realpathSync(target), "server.sock"));
    expect(statSync(paths.serverSocket()).isSocket()).toBe(true);
    expect(await serverRunning()).toBe(true);
  });

  it("refuses a home inside a folder other users can write to, and accepts it when that folder has the sticky bit", async () => {
    const parent = join(tmp, "shared");
    mkdirSync(parent);
    chmodSync(parent, OPEN_PARENT_MODE);
    process.env.ONE_BRAIN_HOME = join(parent, "home");
    expect(() => ensureHome()).toThrow(realpathSync(parent));
    await expect(startLocalServer(randomUUID())).rejects.toThrow(realpathSync(parent));
    await expect(serverRunning()).rejects.toThrow(realpathSync(parent));
    expect(readdirSync(parent)).toEqual([]);
    chmodSync(parent, STICKY_OPEN_PARENT_MODE);
    await listen();
    expect(await serverRunning()).toBe(true);
  });

  it("accepts a home in the person's own home folder", async () => {
    const home = mkdtempSync(join(userInfo().homedir, ".ob-"));
    try {
      process.env.ONE_BRAIN_HOME = home;
      chmodSync(home, 0o700);
      await listen();
      expect(await serverRunning()).toBe(true);
    } finally {
      await stopServers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a socket path over the limit before listening, and listens at the limit", async () => {
    const long = homeWithLongestPathOf(SOCKET_LIMIT_BYTES + 1);
    process.env.ONE_BRAIN_HOME = long;
    expect(Buffer.byteLength(join(long, LONGEST_BIND_NAME))).toBe(SOCKET_LIMIT_BYTES + 1);
    expect(Buffer.byteLength(join(long, "server.sock"))).toBeLessThanOrEqual(SOCKET_LIMIT_BYTES);
    await expect(startLocalServer(randomUUID())).rejects.toThrow("ONE_BRAIN_HOME");
    expect(existsSync(long)).toBe(false);
    process.env.ONE_BRAIN_HOME = homeWithLongestPathOf(SOCKET_LIMIT_BYTES);
    ensureHome();
    await listen();
    expect(await serverRunning()).toBe(true);
  });

  it("refuses a request with no hook token", async () => {
    await listen();
    for (const path of ["/mcp", "/hook"]) {
      const response = await ask(path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{}",
      });
      expect(response.status).toBe(401);
    }
  });

  it("stores a hook event sent with a hook token over the socket", async () => {
    const local = localConfig();
    await ensureIdentity(local);
    const { raw } = await issueHookToken({ userId: local.userId, tenantId: local.tenantId, label: "test", host: "codex" });
    await listen(local.tenantId);
    const eventName = `Stop${randomUUID()}`;
    const response = await ask("/hook", {
      method: "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: eventName, session_id: randomUUID() }),
    });
    expect(response.status).toBe(204);
    expect(await prisma.eventLog.count({ where: { tenantId: local.tenantId, eventType: `hook.${eventName.toLowerCase()}` } })).toBe(1);
  });

  it("answers /pid with its own pid", async () => {
    await listen();
    const answer = await ask("/pid");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ pid: process.pid });
  });

  it("works through the embedding queue by itself", async () => {
    const local = localConfig();
    await ensureIdentity(local);
    await listen(local.tenantId);
    await writeOneDecision(local);
    const indexed = await waitFor(async () => (await prisma.vectorRecord.count({ where: { tenantId: local.tenantId } })) > 0, 3000);
    expect(indexed).toBe(true);
  });

  it("removes a socket file nothing answers on, and starts the server", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    expect(statSync(paths.serverSocket()).isSocket()).toBe(true);
    let launches = 0;
    await ensureServer(local, async (config) => {
      launches += 1;
      await launchHere(config);
    });
    expect(launches).toBe(1);
    expect(await serverRunning()).toBe(true);
  });

  it("keeps and reuses a socket that answers", async () => {
    const local = localConfig();
    writeConfig(local);
    servers.push(await listenAsServer(process.pid));
    let launches = 0;
    await ensureServer(local, () => {
      launches += 1;
    });
    expect(launches).toBe(0);
    expect(await serverRunning()).toBe(true);
  });

  it("keeps its own server when the health answer is slow", async () => {
    const local = localConfig();
    writeConfig(local);
    startStandIn("stand-in-slow.cjs", `let answered = 0;
server.removeAllListeners("request");
server.on("request", (req, res) => {
  const reply = () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer(req)));
  };
  if (req.url === "/healthz" && answered++ === 0) setTimeout(reply, ${SLOW_HEALTH_MS});
  else reply();
});`);
    expect(await waitFor(() => existsSync(paths.serverPid()), 5000)).toBe(true);
    let launches = 0;
    await ensureServer(local, () => {
      launches += 1;
    });
    expect(launches).toBe(0);
    expect(await serverRunning()).toBe(true);
  });

  it("starts one server when two starters arrive at the same moment", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    let launches = 0;
    const launch = async (config: LocalConfig) => {
      launches += 1;
      await launchHere(config);
    };
    await Promise.all([ensureServer(local, launch), ensureServer(local, launch)]);
    expect(launches).toBe(1);
    expect(await serverRunning()).toBe(true);
  });

  it("does nothing on stop when there is no pid file", async () => {
    servers.push(await listenAsServer(process.pid));
    await stopServer();
    expect(await serverRunning()).toBe(true);
  });

  it("waits for a live pid's server, then starts a new one when nothing answers, without signalling the old pid", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    const bystander = startBystander();
    writeFileSync(paths.serverPid(), String(bystander));
    let launches = 0;
    const started = Date.now();
    await ensureServer(local, async (config) => {
      launches += 1;
      await launchHere(config);
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(LIVE_PID_WAIT_MS);
    expect(launches).toBe(1);
    expect(await serverRunning()).toBe(true);
    expect(alive(bystander)).toBe(true);
  });

  it("keeps a live pid's server that starts answering during the wait, and launches nothing", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    const script = standIn("stand-in-late.cjs", `${HEALTH_SERVER}
setTimeout(() => {
  fs.rmSync(socket, { force: true });
  server.listen(socket);
}, 1500);
`);
    const child = spawn(process.execPath, [script], { env: { ...process.env, ONE_BRAIN_MCP_URL: `unix:${paths.serverSocket()}` }, stdio: "ignore" });
    if (child.pid === undefined) throw new Error("no pid");
    children.push(child.pid);
    writeFileSync(paths.serverPid(), String(child.pid));
    let launches = 0;
    await ensureServer(local, () => {
      launches += 1;
    });
    expect(launches).toBe(0);
    expect(await serverRunning()).toBe(true);
  });

  it("removes every leftover bind name when it decides to launch", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    leaveBindName();
    leaveBindName();
    expect(bindNames()).toHaveLength(2);
    await ensureServer(local, launchHere);
    expect(bindNames()).toEqual([]);
    expect(await serverRunning()).toBe(true);
  });

  it("publishes a socket file the hook script accepts as a socket of this account", async () => {
    await listen();
    const check = spawnSync("/bin/bash", ["-c", '[ -S "$1" ] && [ -O "$1" ]', "check", paths.serverSocket()]);
    expect(check.status).toBe(0);
    expect(bindNames()).toEqual([]);
  });

  it("removes a socket file nothing answers on when the pid file names a process that has exited", async () => {
    const local = localConfig();
    writeConfig(local);
    leaveStaleSocket();
    const exited = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
    writeFileSync(paths.serverPid(), exited);
    let launches = 0;
    await ensureServer(local, async (config) => {
      launches += 1;
      await launchHere(config);
    });
    expect(launches).toBe(1);
    expect(await serverRunning()).toBe(true);
  });

  it("leaves a newer server's socket file in place when an older server closes", async () => {
    const stopOlder = await listen();
    rmSync(paths.serverSocket());
    await listen();
    stopOlder();
    expect(statSync(paths.serverSocket()).isSocket()).toBe(true);
    expect(await serverRunning()).toBe(true);
  });

  it("stops a served server at once while a queue run is in flight, and leaves no socket, bind name or pid file", async () => {
    const marker = join(tmp, "queue-run-started");
    const child = spawn(process.execPath, ["--import", "tsx", heldQueueServe(marker)], {
      env: { ...process.env, SERVE_CONFIG: JSON.stringify(localConfig()) },
      stdio: "ignore",
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error("no pid");
    children.push(pid);
    expect(await waitFor(() => existsSync(marker), START_LIMIT_MS)).toBe(true);
    expect(await serverRunning()).toBe(true);
    expect(readFileSync(paths.serverPid(), "utf8")).toBe(String(pid));
    expect(statSync(paths.serverPid()).mode & PERMISSION_BITS).toBe(CREDENTIALS_MODE);
    const started = Date.now();
    await stopServer();
    expect(Date.now() - started).toBeLessThan(STOP_LIMIT_MS);
    expect(await waitFor(() => !alive(pid), DEATH_POLL_MS)).toBe(true);
    expect(existsSync(paths.serverSocket())).toBe(false);
    expect(existsSync(paths.serverPid())).toBe(false);
    expect(bindNames()).toEqual([]);
  });

  it("leaves the pid file alone on exit when it names another server", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", heldQueueServe(join(tmp, "queue-run-started"))], {
      env: { ...process.env, SERVE_CONFIG: JSON.stringify(localConfig()) },
      stdio: "ignore",
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error("no pid");
    children.push(pid);
    expect(await waitFor(() => serverRunning(), START_LIMIT_MS)).toBe(true);
    const newer = String(startBystander());
    writeFileSync(paths.serverPid(), newer);
    process.kill(pid, "SIGTERM");
    expect(await waitFor(() => !alive(pid), STOP_LIMIT_MS)).toBe(true);
    expect(readFileSync(paths.serverPid(), "utf8")).toBe(newer);
  });

  it("exits cleanly on SIGTERM when the pid file is already gone by the time it removes it", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", heldQueueServe(join(tmp, "queue-run-started"), pidFileVanishesOnceRead())], {
      env: { ...process.env, SERVE_CONFIG: JSON.stringify(localConfig()) },
      stdio: "ignore",
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error("no pid");
    children.push(pid);
    const exit: { code?: number | null } = {};
    child.once("exit", (code) => {
      exit.code = code;
    });
    expect(await waitFor(() => serverRunning(), START_LIMIT_MS)).toBe(true);
    process.kill(pid, "SIGTERM");
    expect(await waitFor(() => "code" in exit, STOP_LIMIT_MS)).toBe(true);
    expect(exit.code).toBe(0);
    expect(existsSync(paths.serverPid())).toBe(false);
    expect(existsSync(paths.serverSocket())).toBe(false);
  });

  it("tries the hard link under a private name, never the public socket name, and leaves no socket behind", async () => {
    const local = localConfig();
    writeConfig(local);
    writeFileSync(paths.linkProbe(), "");
    mockLink.mockClear();
    let linkedTo: unknown[] = [];
    let socketsLeft: string[] = [];
    await ensureServer(local, async (config) => {
      linkedTo = mockLink.mock.calls.map(([, to]) => to);
      socketsLeft = readdirSync(homeDir()).filter((name) => statSync(join(homeDir(), name)).isSocket());
      await launchHere(config);
    });
    expect(linkedTo).toHaveLength(1);
    expect(linkedTo).not.toContain(paths.serverSocket());
    expect(socketsLeft).toEqual([]);
    expect(await serverRunning()).toBe(true);
  });

  it("refuses a home whose file system cannot hard-link the socket, on the server and on the starter", async () => {
    const local = localConfig();
    writeConfig(local);
    mockLink.mockImplementationOnce(linkFailure("ENOTSUP"));
    const served = startLocalServer(randomUUID());
    await expect(served).rejects.toThrow(HomeRefusedError);
    await expect(served).rejects.toThrow(homeDir());
    expect(existsSync(paths.serverSocket())).toBe(false);
    mockLink.mockImplementationOnce(linkFailure("ENOTSUP"));
    let launches = 0;
    const started = ensureServer(local, () => {
      launches += 1;
    });
    await expect(started).rejects.toThrow(HomeRefusedError);
    await expect(started).rejects.toThrow(homeDir());
    expect(launches).toBe(0);
    expect(existsSync(paths.serverSocket())).toBe(false);
    expect(bindNames()).toEqual([]);
  });

  it("passes on a link error that is not about the file system as it is", async () => {
    mockLink.mockImplementationOnce(linkFailure("EEXIST"));
    const served = startLocalServer(randomUUID());
    await expect(served).rejects.toThrow("EEXIST");
    await expect(served).rejects.not.toThrow(HomeRefusedError);
  });

  it("does not stop a process it cannot identify", async () => {
    writeFileSync(paths.serverPid(), String(process.pid));
    await stopServer();
    expect(() => process.kill(process.pid, 0)).not.toThrow();
    expect(existsSync(paths.serverPid())).toBe(true);
  });

  it("does not signal the pid file's process when the server on the socket reports another pid", async () => {
    servers.push(await listenAsServer(process.pid));
    const bystander = startBystander();
    writeFileSync(paths.serverPid(), String(bystander));
    await stopServer();
    expect(() => process.kill(bystander, 0)).not.toThrow();
    expect(await serverRunning()).toBe(true);
  });

  it("stops the server it started and leaves no socket file", async () => {
    startStandIn("stand-in-stop.cjs", `process.on("SIGTERM", () => server.close(() => process.exit(0)));`);
    expect(await waitFor(() => serverRunning(), 5000)).toBe(true);
    await stopServer();
    expect(await serverRunning()).toBe(false);
    expect(existsSync(paths.serverPid())).toBe(false);
    expect(existsSync(paths.serverSocket())).toBe(false);
  });

  it("treats a pid that is not a plain number as no pid", async () => {
    const pid = startStandIn("stand-in-spellings.cjs", `process.on("SIGTERM", () => server.close(() => process.exit(0)));`);
    expect(await waitFor(() => serverRunning(), 5000)).toBe(true);
    for (const text of [`0${pid}`, `+${pid}`, `${pid}.0`, ` ${pid}x`, `0x${pid.toString(16)}`]) {
      writeFileSync(paths.serverPid(), text);
      await expect(stopServer()).resolves.toBeUndefined();
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(await serverRunning()).toBe(true);
    }
  });

  it("says so when the server does not stop", async () => {
    startStandIn("stand-in-stubborn.cjs", `process.on("SIGTERM", () => {});`);
    expect(await waitFor(() => serverRunning(), 5000)).toBe(true);
    await expect(stopServer()).rejects.toThrow();
    expect(existsSync(paths.serverPid())).toBe(true);
    expect(await serverRunning()).toBe(true);
  });

  it("starts the default launcher with serve, the local settings and a detached log", async () => {
    const local = localConfig();
    writeConfig(local);
    const record = join(tmp, "record.json");
    const script = standIn(
      "stand-in.cjs",
      `${HEALTH_SERVER}
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), url: process.env.ONE_BRAIN_MCP_URL, pid: process.pid }));
server.listen(socket, () => fs.writeFileSync(${JSON.stringify(paths.serverPid())}, String(process.pid)));
`,
    );
    process.argv[1] = script;
    await ensureServer(local);
    const seen = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; url: string; pid: number };
    children.push(seen.pid);
    expect(seen.args).toEqual(["serve"]);
    expect(seen.url).toBe(`unix:${paths.serverSocket()}`);
    const groupOf = (pid: number) => execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    expect(groupOf(seen.pid)).toBe(String(seen.pid));
    expect(existsSync(join(paths.logs(), "server.log"))).toBe(true);
  });

  it("leaves another workspace's queue alone", async () => {
    const mine = localConfig();
    const other = localConfig();
    await ensureIdentity(mine);
    await ensureIdentity(other);
    for (const local of [mine, other]) await writeOneDecision(local);
    await listen(mine.tenantId);
    expect(await waitFor(async () => (await prisma.vectorRecord.count({ where: { tenantId: mine.tenantId } })) > 0, 3000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await prisma.vectorRecord.count({ where: { tenantId: other.tenantId } })).toBe(0);
    expect(await prisma.continuityOutbox.count({ where: { tenantId: other.tenantId, queueName: "vector-index", status: "pending" } })).toBeGreaterThan(0);
  });

  it("refuses to start the detached server when this process has no script path", async () => {
    const local = localConfig();
    writeConfig(local);
    process.argv.splice(1);
    await expect(ensureServer(local)).rejects.toThrow("no script path");
    expect(existsSync(join(paths.logs(), "server.log"))).toBe(false);
  });

  it("keeps reading a config written with a server port by an earlier build", async () => {
    const local = localConfig();
    writeFileSync(paths.config(), JSON.stringify({ ...local, server: { port: 4100 } }));
    expect(readConfig()).toMatchObject(local);
    let launches = 0;
    await ensureServer(local, async (config) => {
      launches += 1;
      await launchHere(config);
    });
    expect(launches).toBe(1);
    expect(await serverRunning()).toBe(true);
  });
});

describe("the embed route", () => {
  const MAX_BODY_BYTES = 1024 * 1024;

  function post(body: string) {
    return ask("/embed", { method: "POST", body });
  }

  it("returns one vector per text with no token", async () => {
    await listen();
    const response = await post(JSON.stringify({ texts: ["first", "second"] }));
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { vectors: number[][] };
    expect(body.vectors).toHaveLength(2);
    expect(body.vectors[0]).toHaveLength(1536);
  });

  it("answers 405 to other methods", async () => {
    await listen();
    expect((await ask("/embed")).status).toBe(405);
    expect((await ask("/embed", { method: "PUT", body: "{}" })).status).toBe(405);
  });

  it("answers 400 to a body that is not a list of texts", async () => {
    await listen();
    for (const body of ["not json", "{}", JSON.stringify({ texts: "a" }), JSON.stringify({ texts: [1] }), JSON.stringify([])]) {
      expect((await post(body)).status).toBe(400);
    }
  });

  it("answers 413 to a body over 1 MB", async () => {
    await listen();
    const big = JSON.stringify({ texts: ["x".repeat(MAX_BODY_BYTES)] });
    expect((await post(big)).status).toBe(413);
  });

  it("answers 413 every time to bodies far over 1 MB", async () => {
    await listen();
    for (const megabytes of [5, 50]) {
      const big = JSON.stringify({ texts: ["x".repeat(megabytes * MAX_BODY_BYTES)] });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await post(big)).status).toBe(413);
      }
    }
  });

  it("survives a client that aborts mid-body and keeps answering", async () => {
    await listen();
    const rejections: unknown[] = [];
    const record = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", record);
    try {
      const socket = connect(paths.serverSocket());
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.write(`POST /embed HTTP/1.1\r\nhost: x\r\ncontent-length: 1000\r\n\r\n{"texts"`);
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS * 2));
      const response = await post(JSON.stringify({ texts: ["a"] }));
      expect(response.status).toBe(200);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
