import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_SCRIPT } from "./hook-script.js";

const TOKEN = "obh_test_token";
const EVENT = { hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Edit" };
const FAST_MS = 1000;
const LATE_START_MS = 2000;
const DELIVERY_WAIT_MS = 8000;

const dirs: string[] = [];
const servers: Array<Server | NetServer> = [];
const sockets: Socket[] = [];
const hookUrls: string[] = [];
const STOP_RETRY_MS = 15_000;
const LOG_WAIT_MS = 5000;

interface Received {
  path: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

function setup(mcpUrl: string): { home: string; script: string } {
  const home = mkdtempSync(join(tmpdir(), "hook-script-"));
  dirs.push(home);
  const script = join(home, "hook.sh");
  writeFileSync(script, HOOK_SCRIPT);
  chmodSync(script, 0o755);
  mkdirSync(join(home, ".config/onebrain"), { recursive: true });
  writeFileSync(join(home, ".config/onebrain/credentials"), `HOOK_TOKEN=${TOKEN}\nMCP_URL=${mcpUrl}\n`);
  hookUrls.push(`${mcpUrl.replace(/\/mcp$/, "")}/hook`);
  return { home, script };
}

function run(script: string, home: string, env: NodeJS.ProcessEnv = { ...process.env, HOME: home }) {
  const started = Date.now();
  const result = spawnSync("bash", [script], { input: JSON.stringify(EVENT), env, encoding: "utf8" });
  return { result, elapsed: Date.now() - started };
}

function listenOn(server: Server | NetServer, port = 0): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no TCP address");
      resolve(address.port);
    });
  });
}

function recordingServer(received: Received[]): Server {
  return createHttpServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        path: req.url,
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
      });
      res.statusCode = 204;
      res.end();
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
}

afterEach(async () => {
  for (const dir of dirs) spawnSync("pkill", ["-f", dir]);
  for (const hookUrl of hookUrls.splice(0)) spawnSync("pkill", ["-f", hookUrl.replace(/^http:\/\//, "")]);
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("HOOK_SCRIPT", () => {
  it("returns in under 1 second when the server never answers", async () => {
    const silent = createNetServer((socket) => sockets.push(socket));
    const port = await listenOn(silent);
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    const { result, elapsed } = run(script, home);
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(FAST_MS);
  });

  it("stops retrying within 15 seconds when the server never answers", async () => {
    const silent = createNetServer((socket) => sockets.push(socket));
    const port = await listenOn(silent);
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    run(script, home);
    await new Promise((r) => setTimeout(r, STOP_RETRY_MS));
    expect(spawnSync("pgrep", ["-f", `127.0.0.1:${port}/hook`]).status).toBe(1);
  }, 25_000);

  it("keeps the hook token out of the running curl's arguments", async () => {
    const silent = createNetServer((socket) => sockets.push(socket));
    const port = await listenOn(silent);
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    run(script, home);
    const curlCommands = () => execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("curl") && line.includes(`127.0.0.1:${port}/hook`));
    await waitFor(() => sockets.length > 0 && curlCommands().length > 0, LOG_WAIT_MS);
    const seen = curlCommands();
    expect(seen.length).toBeGreaterThan(0);
    for (const command of seen) expect(command).not.toContain(TOKEN);
  });

  it("logs a rejected token and still returns at once", async () => {
    const rejecting = createHttpServer((_req, res) => {
      res.statusCode = 401;
      res.end();
    });
    const port = await listenOn(rejecting);
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    const { result, elapsed } = run(script, home);
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(FAST_MS);
    const logFile = join(home, ".config/onebrain/hook.log");
    await waitFor(() => existsSync(logFile), LOG_WAIT_MS);
    expect(readFileSync(logFile, "utf8")).toContain("token rejected");
  });

  it("returns in under 1 second when nothing listens", async () => {
    const probe = createNetServer();
    const port = await listenOn(probe);
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    servers.length = 0;
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    const { result, elapsed } = run(script, home);
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(FAST_MS);
  });

  it("delivers the raw event with the hook token", async () => {
    const received: Received[] = [];
    const port = await listenOn(recordingServer(received));
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    run(script, home);
    await waitFor(() => received.length > 0, DELIVERY_WAIT_MS);
    expect(received).toEqual([{ path: "/hook", authorization: `Bearer ${TOKEN}`, body: EVENT }]);
  });

  it("delivers an event to a server that starts 2 seconds later", async () => {
    const probe = createNetServer();
    const port = await listenOn(probe);
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    servers.length = 0;
    const received: Received[] = [];
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    run(script, home);
    await new Promise((r) => setTimeout(r, LATE_START_MS));
    await listenOn(recordingServer(received), port);
    await waitFor(() => received.length > 0, DELIVERY_WAIT_MS);
    expect(received.map((r) => r.body)).toEqual([EVENT]);
  }, 15_000);

  it("runs with no jq on the PATH", async () => {
    const received: Received[] = [];
    const port = await listenOn(recordingServer(received));
    const { home, script } = setup(`http://127.0.0.1:${port}/mcp`);
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const tool of ["bash", "cat", "curl", "date", "mkdir", "dirname", "printf"]) {
      const found = execFileSync("which", [tool], { encoding: "utf8" }).trim();
      symlinkSync(found, join(bin, tool));
    }
    expect(existsSync(join(bin, "jq"))).toBe(false);
    run(script, home, { HOME: home, PATH: bin });
    await waitFor(() => received.length > 0, DELIVERY_WAIT_MS);
    expect(received.map((r) => r.body)).toEqual([EVENT]);
  });

  it("prints nothing and exits 0 when the credentials file is missing", () => {
    const { home, script } = setup("http://127.0.0.1:1/mcp");
    rmSync(join(home, ".config/onebrain/credentials"));
    const { result } = run(script, home);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});
