import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unwatchFile, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeDecisionForPrincipal } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { issueHookToken } from "@one-brain/mcp-server/hook-auth";
import { embedToken } from "./env.js";
import { ensureIdentity } from "./database.js";
import { paths, readConfig, vectorsByFor, writeConfig, type LocalConfig } from "./home.js";
import { closeLocalServer, ensureServer, rewriteHookCredentials, serve, serverRunning, startLocalServer, stopServer } from "./local-server.js";
import { findFreePort } from "./pg0.js";

const mockDrain = vi.hoisted(() => vi.fn());

vi.mock("@one-brain/continuity-writes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@one-brain/continuity-writes")>();
  mockDrain.mockImplementation(actual.drainVectorOutbox);
  return { ...actual, drainVectorOutbox: mockDrain };
});

const EMBED_TOKEN = embedToken("test-password");
const CREDENTIALS_MODE = 0o600;
const WAIT_STEP_MS = 100;
const SLOW_HEALTH_MS = 2000;

const created: { userId: string; tenantId: string }[] = [];
const servers: Server[] = [];
const children: number[] = [];
let tmp = "";
let saved: NodeJS.ProcessEnv;
let savedArgv: string[] = [];

function localConfig(port = 1): LocalConfig {
  const ids = { userId: randomUUID(), tenantId: randomUUID() };
  created.push(ids);
  return {
    version: 1,
    email: `${ids.userId}@example.test`,
    ...ids,
    search: { mode: "text", vectorsBy: vectorsByFor("text"), generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: "x" },
    server: { port },
    migratedWith: null,
  };
}

async function listen(port = 0, tenantId: string = randomUUID()): Promise<{ server: Server; port: number }> {
  const server = await startLocalServer(port, tenantId, EMBED_TOKEN);
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return { server, port: address.port };
}

async function occupy(): Promise<{ close: () => Promise<void>; port: number }> {
  const sockets = new Set<Socket>();
  const blocker = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const address = blocker.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return { port: address.port, close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => blocker.close(() => resolve()));
    },
  };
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

function credentialsFile(name: string, lines: string[]): string {
  const dir = join(tmp, ".config", "onebrain");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, lines.join("\n") + "\n", { mode: CREDENTIALS_MODE });
  return file;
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

function startStandIn(name: string, port: number, extra: string): number {
  const script = standIn(
    name,
    `${HEALTH_SERVER}
${extra}
server.listen(port, "127.0.0.1", () => fs.writeFileSync(${JSON.stringify(paths.serverPid())}, String(process.pid)));
`,
  );
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ONE_BRAIN_MCP_URL: `http://127.0.0.1:${port}/mcp` },
    stdio: "ignore",
  });
  if (child.pid === undefined) throw new Error("no pid");
  children.push(child.pid);
  return child.pid;
}

function standIn(name: string, body: string): string {
  const file = join(tmp, name);
  writeFileSync(file, body);
  return file;
}

const HEALTH_SERVER = `
const http = require("node:http");
const fs = require("node:fs");
const port = Number(new URL(process.env.ONE_BRAIN_MCP_URL).port);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/pid" ? { pid: process.pid } : { ok: true, name: "one-brain-mcp" }));
});
`;

beforeEach(() => {
  saved = { ...process.env };
  savedArgv = [...process.argv];
  tmp = mkdtempSync(join(tmpdir(), "one-brain-local-server-"));
  process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
  process.env.HOME = tmp;
  process.env.EMBEDDING_PROVIDER = "deterministic";
  delete process.env.JWT_SECRET;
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
    for (const server of servers.splice(0)) await closeLocalServer(server);
    unwatchFile(paths.config());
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
  it("listens on 127.0.0.1 only", async () => {
    const { server } = await listen();
    expect(server.address()).toMatchObject({ address: "127.0.0.1" });
  });

  it("refuses a request with no hook token", async () => {
    const { port } = await listen();
    for (const path of ["/mcp", "/hook"]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{}",
      });
      expect(response.status).toBe(401);
    }
  });

  it("stores a hook event sent with a hook token", async () => {
    const local = localConfig();
    await ensureIdentity(local);
    const { raw } = await issueHookToken({ userId: local.userId, tenantId: local.tenantId, label: "test", host: "codex" });
    const { port } = await listen(0, local.tenantId);
    const eventName = `Stop${randomUUID()}`;
    const response = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: eventName, session_id: randomUUID() }),
    });
    expect(response.status).toBe(204);
    expect(await prisma.eventLog.count({ where: { tenantId: local.tenantId, eventType: `hook.${eventName.toLowerCase()}` } })).toBe(1);
  });

  it("works through the embedding queue by itself", async () => {
    const local = localConfig();
    await ensureIdentity(local);
    await listen(0, local.tenantId);
    await writeOneDecision(local);
    const indexed = await waitFor(async () => (await prisma.vectorRecord.count({ where: { tenantId: local.tenantId } })) > 0, 3000);
    expect(indexed).toBe(true);
  });

  it("moves to a free port when the saved one is taken, and updates local hook credentials", async () => {
    const blocker = await occupy();
    try {
      const local = localConfig(blocker.port);
      writeConfig(local);
      const mine = credentialsFile("credentials-codex", ["HOOK_TOKEN=abc", `MCP_URL=http://127.0.0.1:${blocker.port}/mcp`]);
      const hosted = credentialsFile("credentials-cursor", ["HOOK_TOKEN=def", "MCP_URL=https://hosted.example/mcp"]);
      const otherStack = credentialsFile("credentials-windsurf", ["HOOK_TOKEN=ghi", "MCP_URL=http://127.0.0.1:3001/mcp"]);
      const next = await ensureServer(local, async (config) => {
        await listen(config.server.port, config.tenantId);
      });
      expect(next.server.port).not.toBe(blocker.port);
      expect(readConfig()?.server.port).toBe(next.server.port);
      expect(readFileSync(mine, "utf8")).toContain(`MCP_URL=http://127.0.0.1:${next.server.port}/mcp`);
      expect(readFileSync(hosted, "utf8")).toContain("MCP_URL=https://hosted.example/mcp");
      expect(readFileSync(otherStack, "utf8")).toContain("MCP_URL=http://127.0.0.1:3001/mcp");
    } finally {
      await blocker.close();
    }
  });

  it("does not stop a process it cannot identify", async () => {
    const port = await findFreePort();
    writeConfig(localConfig(port));
    writeFileSync(paths.serverPid(), String(process.pid));
    await stopServer();
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  });

  it("starts the default launcher with serve, the local settings and a detached log", async () => {
    const port = await findFreePort();
    const local = localConfig(port);
    writeConfig(local);
    const record = join(tmp, "record.json");
    const script = standIn(
      "stand-in.cjs",
      `${HEALTH_SERVER}
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), url: process.env.ONE_BRAIN_MCP_URL, pid: process.pid }));
server.listen(port, "127.0.0.1", () => console.log("stand-in ready"));
`,
    );
    process.argv[1] = script;
    const next = await ensureServer(local);
    const seen = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; url: string; pid: number };
    children.push(seen.pid);
    expect(next.server.port).toBe(port);
    expect(seen.args).toEqual(["serve"]);
    expect(seen.url).toBe(`http://127.0.0.1:${port}/mcp`);
    const groupOf = (pid: number) => execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    expect(groupOf(seen.pid)).toBe(String(seen.pid));
    expect(existsSync(join(paths.logs(), "server.log"))).toBe(true);
  });

  it("stops the server it started", async () => {
    const port = await findFreePort();
    writeConfig(localConfig(port));
    startStandIn("stand-in-stop.cjs", port, `process.on("SIGTERM", () => server.close(() => process.exit(0)));`);
    expect(await waitFor(() => serverRunning(port), 5000)).toBe(true);
    await stopServer();
    expect(await serverRunning(port)).toBe(false);
    expect(existsSync(paths.serverPid())).toBe(false);
  });

  it("does not signal a process the server does not vouch for", async () => {
    const { port } = await listen();
    writeConfig(localConfig(port));
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    if (bystander.pid === undefined) throw new Error("no pid");
    children.push(bystander.pid);
    writeFileSync(paths.serverPid(), String(bystander.pid));
    await stopServer();
    expect(() => process.kill(bystander.pid as number, 0)).not.toThrow();
    expect(await serverRunning(port)).toBe(true);
  });

  it("treats a pid that is not a plain number as no pid", async () => {
    const port = await findFreePort();
    writeConfig(localConfig(port));
    const pid = startStandIn("stand-in-spellings.cjs", port, `process.on("SIGTERM", () => server.close(() => process.exit(0)));`);
    expect(await waitFor(() => serverRunning(port), 5000)).toBe(true);
    for (const text of [`0${pid}`, `+${pid}`, `${pid}.0`, ` ${pid}x`, `0x${pid.toString(16)}`]) {
      writeFileSync(paths.serverPid(), text);
      await expect(stopServer()).resolves.toBeUndefined();
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(await serverRunning(port)).toBe(true);
    }
  });

  it("says so when the server does not stop", async () => {
    const port = await findFreePort();
    writeConfig(localConfig(port));
    startStandIn("stand-in-stubborn.cjs", port, `process.on("SIGTERM", () => {});`);
    expect(await waitFor(() => serverRunning(port), 5000)).toBe(true);
    await expect(stopServer()).rejects.toThrow();
    expect(existsSync(paths.serverPid())).toBe(true);
    expect(await serverRunning(port)).toBe(true);
  });

  it("keeps its own server when the health answer is slow, and does not move the port", async () => {
    const port = await findFreePort();
    const local = localConfig(port);
    writeConfig(local);
    startStandIn("stand-in-slow.cjs", port, `let answered = 0;
server.removeAllListeners("request");
server.on("request", (req, res) => {
  const reply = () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/pid" ? { pid: process.pid } : { ok: true, name: "one-brain-mcp" }));
  };
  if (req.url === "/healthz" && answered++ === 0) setTimeout(reply, ${SLOW_HEALTH_MS});
  else reply();
});`);
    expect(await waitFor(() => existsSync(paths.serverPid()), 5000)).toBe(true);
    let launches = 0;
    const next = await ensureServer(local, () => {
      launches += 1;
    });
    expect(launches).toBe(0);
    expect(next.server.port).toBe(port);
    expect(readConfig()?.server.port).toBe(port);
  });

  it("starts one server when two starters arrive at the same moment", async () => {
    const blocker = await occupy();
    try {
      const local = localConfig(blocker.port);
      writeConfig(local);
      let launches = 0;
      const launch = async (config: LocalConfig) => {
        launches += 1;
        await listen(config.server.port, config.tenantId);
      };
      const [first, second] = await Promise.all([ensureServer(local, launch), ensureServer(local, launch)]);
      expect(launches).toBe(1);
      expect(first.server.port).toBe(second.server.port);
      expect(readConfig()?.server.port).toBe(first.server.port);
    } finally {
      await blocker.close();
    }
  });

  it("leaves another workspace's queue alone", async () => {
    const mine = localConfig();
    const other = localConfig();
    await ensureIdentity(mine);
    await ensureIdentity(other);
    for (const local of [mine, other]) await writeOneDecision(local);
    await listen(0, mine.tenantId);
    expect(await waitFor(async () => (await prisma.vectorRecord.count({ where: { tenantId: mine.tenantId } })) > 0, 3000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await prisma.vectorRecord.count({ where: { tenantId: other.tenantId } })).toBe(0);
    expect(await prisma.continuityOutbox.count({ where: { tenantId: other.tenantId, queueName: "vector-index", status: "pending" } })).toBeGreaterThan(0);
  });

  it("closing waits for the queue run in flight", async () => {
    let release: () => void = () => undefined;
    let held = false;
    mockDrain.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          held = true;
          release = () => resolve({ processed: 0, failed: 0 });
        }),
    );
    const { server } = await listen();
    let closed = false;
    let closing: Promise<void> = Promise.resolve();
    try {
      expect(await waitFor(() => held, 3000)).toBe(true);
      closing = closeLocalServer(server).then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(closed).toBe(false);
    } finally {
      release();
    }
    await closing;
    expect(closed).toBe(true);
  });

  it("serves with the pid file and removes it on close", async () => {
    const port = await findFreePort();
    const local = localConfig(port);
    await ensureIdentity(local);
    const server = await serve(local);
    servers.push(server);
    expect(readFileSync(paths.serverPid(), "utf8")).toBe(String(process.pid));
    expect(statSync(paths.serverPid()).mode & 0o777).toBe(CREDENTIALS_MODE);
    expect(await serverRunning(port)).toBe(true);
    await closeLocalServer(server);
    expect(existsSync(paths.serverPid())).toBe(false);
  });

  it("refuses to start the detached server when this process has no script path", async () => {
    const port = await findFreePort();
    const local = localConfig(port);
    writeConfig(local);
    process.argv.splice(1);
    await expect(ensureServer(local)).rejects.toThrow("no script path");
    expect(existsSync(join(paths.logs(), "server.log"))).toBe(false);
  });
});

describe("rewriteHookCredentials", () => {
  const from = "http://127.0.0.1:1111/mcp";
  const to = "http://127.0.0.1:2222/mcp";

  it("leaves the other lines of a credentials file alone", () => {
    const file = credentialsFile("credentials-claude-code", ["HOOK_TOKEN=obh_secret", "# kept as written", `MCP_URL=${from}`]);
    chmodSync(file, CREDENTIALS_MODE);
    expect(rewriteHookCredentials(from, to)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(`HOOK_TOKEN=obh_secret\n# kept as written\nMCP_URL=${to}\n`);
    expect(statSync(file).mode & 0o777).toBe(CREDENTIALS_MODE);
  });

  it("leaves another local stack's credentials alone", () => {
    const file = credentialsFile("credentials-codex", ["HOOK_TOKEN=x", "MCP_URL=http://127.0.0.1:3001/mcp"]);
    const before = readFileSync(file, "utf8");
    expect(rewriteHookCredentials(from, to)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps CRLF line endings while rewriting the URL", () => {
    const dir = join(tmp, ".config", "onebrain");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "credentials-cursor");
    writeFileSync(file, `HOOK_TOKEN=x\r\nMCP_URL=${from}\r\n`, { mode: CREDENTIALS_MODE });
    expect(rewriteHookCredentials(from, to)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(`HOOK_TOKEN=x\r\nMCP_URL=${to}\r\n`);
  });
});

describe("the embed route", () => {
  const MAX_BODY_BYTES = 1024 * 1024;

  async function post(port: number, body: string, token: string | null = EMBED_TOKEN): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/embed`, {
      method: "POST",
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      body,
    });
  }

  it("answers 401 without the token and with a wrong one, and embeds nothing", async () => {
    const { port } = await listen();
    expect((await post(port, JSON.stringify({ texts: ["a"] }), null)).status).toBe(401);
    expect((await post(port, JSON.stringify({ texts: ["a"] }), "wrong")).status).toBe(401);
    expect((await post(port, JSON.stringify({ texts: ["a"] }), embedToken("other-password"))).status).toBe(401);
  });

  it("returns one vector per text with the right token", async () => {
    const { port } = await listen();
    const response = await post(port, JSON.stringify({ texts: ["first", "second"] }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { vectors: number[][] };
    expect(body.vectors).toHaveLength(2);
    expect(body.vectors[0]).toHaveLength(1536);
  });

  it("answers 405 to other methods", async () => {
    const { port } = await listen();
    expect((await fetch(`http://127.0.0.1:${port}/embed`)).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/embed`, { method: "PUT", body: "{}" })).status).toBe(405);
  });

  it("answers 400 to a body that is not a list of texts", async () => {
    const { port } = await listen();
    for (const body of ["not json", "{}", JSON.stringify({ texts: "a" }), JSON.stringify({ texts: [1] }), JSON.stringify([])]) {
      expect((await post(port, body)).status).toBe(400);
    }
  });

  it("answers 413 to a body over 1 MB", async () => {
    const { port } = await listen();
    const big = JSON.stringify({ texts: ["x".repeat(MAX_BODY_BYTES)] });
    expect((await post(port, big)).status).toBe(413);
  });

  it("answers 413 every time to bodies far over 1 MB", async () => {
    const { port } = await listen();
    for (const megabytes of [5, 50]) {
      const big = JSON.stringify({ texts: ["x".repeat(megabytes * MAX_BODY_BYTES)] });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await post(port, big)).status).toBe(413);
      }
    }
  });

  it("survives a client that aborts mid-body and keeps answering", async () => {
    const { port } = await listen();
    const rejections: unknown[] = [];
    const record = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", record);
    try {
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.write(`POST /embed HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${EMBED_TOKEN}\r\ncontent-length: 1000\r\n\r\n{"texts"`);
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS * 2));
      const response = await post(port, JSON.stringify({ texts: ["a"] }));
      expect(response.status).toBe(200);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
