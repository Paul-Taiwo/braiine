import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, createHarness, makeHome, queryDatabase, readSavedConfig, TEST_TIMEOUT_MS, type Agent, type Home } from "./e2e-support.js";

const LOOPBACK = "127.0.0.1";
const HOOK_BUDGET_MS = 100;
const TIMING_RUNS = 10;
const EVENT_COUNT = 5;
const BULK_EVENT_COUNT = 30;
const LATE_START_MS = 1000;
const SWEEP_MS = "500";
const SWEEP_SETTLE_MS = 3000;
const CONNECT_TIMEOUT_MS = 1500;
const OPENAI_HOST = "api.openai.com";
const PROBE_HOST = "probe.invalid";
const OUTBOX_STATE_SQL = `select count(*) filter (where status in ('pending', 'dispatching'))::int as open, count(*) filter (where status = 'sent')::int as sent from continuity_outbox where queue_name = 'vector-index'`;
const FAKE_DECISION = { title: "We deploy the API to Railway", rationale: "It is the cheapest option we tried" };
const PRELOAD = `const { appendFileSync } = require("node:fs");
const real = globalThis.fetch;
const record = (host) => appendFileSync(process.env.ONE_BRAIN_TEST_FETCH_DIR + "/hosts-" + process.pid + ".txt", host + "\\n");
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  record(url.host);
  if (url.host === "${OPENAI_HOST}") {
    const model = process.env.ONE_BRAIN_TEST_MODEL_URL;
    if (model && url.pathname.endsWith("/chat/completions")) return real(model, init);
    return Promise.reject(new Error("refused ${OPENAI_HOST}"));
  }
  return real(input, init);
};
globalThis.fetch("http://${PROBE_HOST}/").catch(() => {});
`;

type Installed = { script: string; credentials: string; token: string; mcpUrl: string };
type SetupOutput = { hookToken: string; mcpUrl: string; hookScript: string };

function userDir(home: Home): string {
  return join(home.env.HOME ?? "", ".config", "onebrain");
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function hookEvent(index: number, name = "PostToolUse") {
  return { hook_event_name: name, session_id: "capture-e2e", tool_name: "Edit", tool_input: { file: `file-${index}.ts` } };
}

function promptEvent(index: number) {
  return { hook_event_name: "UserPromptSubmit", session_id: "capture-e2e", prompt: `Please look at file-${index}.ts and tell me what it does.` };
}

function toolEvent(index: number) {
  return { ...hookEvent(index), tool_response: "done" };
}

function fireHook(installed: Installed, home: Home, event: unknown, env: NodeJS.ProcessEnv = {}, credentials = installed.credentials): Promise<number> {
  return new Promise((resolveFire, reject) => {
    const started = performance.now();
    const child = spawn("bash", [installed.script], {
      env: { PATH: process.env.PATH, HOME: home.env.HOME, ONEBRAIN_CREDS_FILE: credentials, ...env },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.once("error", reject);
    child.once("exit", () => resolveFire(performance.now() - started));
    child.stdin.end(JSON.stringify(event));
  });
}

function hookRows(home: Home, eventType = "hook.%"): number {
  const rows = queryDatabase<{ n: number }>(home, `select count(*)::int as n from event_log where event_type like '${eventType}'`);
  return rows[0]?.n ?? 0;
}

function serverPid(home: Home): number {
  return Number(readFileSync(join(home.home, "server.pid"), "utf8"));
}

function fetchedHosts(home: Home, pid: number): string[] {
  return readFileSync(join(home.root, "fetch", `hosts-${pid}.txt`), "utf8").split("\n").filter((line) => line.length > 0);
}

function listeningAddresses(pid: number): string[] {
  const output = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return output.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
}

function reaches(host: string, port: number): Promise<boolean> {
  return new Promise((resolveConnect) => {
    const socket: Socket = connect({ host, port, timeout: CONNECT_TIMEOUT_MS });
    socket.once("connect", () => {
      socket.destroy();
      resolveConnect(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolveConnect(false);
    });
    socket.once("error", () => resolveConnect(false));
  });
}

function portOpen(port: number): Promise<boolean> {
  return reaches(LOOPBACK, port);
}

function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry !== undefined && entry.family === "IPv4" && !entry.internal)?.address;
}

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("capture", () => {
  const harness = createHarness();
  const { sockets, spawned, track, start, seeded, stopHome, waitFor, saveSeed, writeSavedConfig } = harness;
  const held: Socket[] = [];

  beforeAll(harness.build);
  afterEach(async () => {
    for (const socket of held.splice(0)) socket.destroy();
    await harness.cleanup();
  });
  afterAll(harness.dispose);

  async function installCapture(home: Home, agent: Agent): Promise<Installed> {
    const output = JSON.parse(await agent.call("brain_setup_capture", { host: "claude-code" })) as SetupOutput;
    mkdirSync(userDir(home), { recursive: true });
    const script = join(userDir(home), "onebrain-hook.sh");
    const credentials = join(userDir(home), "credentials-claude-code");
    writeFileSync(script, output.hookScript);
    chmodSync(script, 0o755);
    writeFileSync(credentials, `HOOK_TOKEN=${output.hookToken}\nMCP_URL=${output.mcpUrl}\n`);
    return { script, credentials, token: output.hookToken, mcpUrl: output.mcpUrl };
  }

  async function startAgentWithCapture(home: Home): Promise<{ agent: Agent; installed: Installed }> {
    const agent = start(home);
    await agent.initialize();
    return { agent, installed: await installCapture(home, agent) };
  }

  function waitForRows(home: Home, count: number, eventType?: string): Promise<void> {
    return waitFor(async () => hookRows(home, eventType) >= count);
  }

  function withPreload(home: Home, extraEnv: NodeJS.ProcessEnv = {}): void {
    const fetchDir = join(home.root, "fetch");
    mkdirSync(fetchDir, { recursive: true });
    const preload = join(home.root, "preload.cjs");
    writeFileSync(preload, PRELOAD);
    Object.assign(home.env, { NODE_OPTIONS: `--require ${preload}`, ONE_BRAIN_TEST_FETCH_DIR: fetchDir, ...extraEnv });
  }

  async function silentListener(): Promise<number> {
    const silent = createServer((socket) => held.push(socket));
    sockets.push(silent);
    await new Promise<void>((resolveListen) => silent.listen(0, LOOPBACK, resolveListen));
    return (silent.address() as AddressInfo).port;
  }

  async function stopServerOnly(home: Home, agent: Agent): Promise<void> {
    agent.stop();
    await agent.exit();
    const { server } = readSavedConfig(home);
    process.kill(serverPid(home), "SIGTERM");
    await waitFor(async () => !(await portOpen(server.port)));
  }

  it("stores hook events with only a stdio agent connected", async () => {
    const home = track(makeHome());
    const agent = start(home);
    await agent.initialize();
    saveSeed(home);
    const installed = await installCapture(home, agent);
    for (let index = 0; index < EVENT_COUNT; index += 1) await fireHook(installed, home, hookEvent(index));
    await waitForRows(home, EVENT_COUNT);
    expect(hookRows(home)).toBe(EVENT_COUNT);
  }, TEST_TIMEOUT_MS);

  it("returns from the hook in under 100 ms with the server up, stopped, and not answering", async () => {
    const home = seeded();
    const { agent, installed } = await startAgentWithCapture(home);
    const times = { up: [] as number[], stopped: [] as number[], silent: [] as number[] };
    for (let run = 0; run < TIMING_RUNS; run += 1) times.up.push(await fireHook(installed, home, hookEvent(run)));
    const silentPort = await silentListener();
    const silentCredentials = join(userDir(home), "credentials-silent");
    writeFileSync(silentCredentials, `HOOK_TOKEN=${installed.token}\nMCP_URL=http://${LOOPBACK}:${silentPort}/mcp\n`);
    for (let run = 0; run < TIMING_RUNS; run += 1) times.silent.push(await fireHook(installed, home, hookEvent(run), {}, silentCredentials));
    agent.stop();
    await agent.exit();
    stopHome(home);
    for (let run = 0; run < TIMING_RUNS; run += 1) times.stopped.push(await fireHook(installed, home, hookEvent(run)));
    const medians = { up: median(times.up), stopped: median(times.stopped), silent: median(times.silent) };
    console.info(`hook medians in ms: ${JSON.stringify(medians)}`);
    expect(medians.up).toBeLessThan(HOOK_BUDGET_MS);
    expect(medians.stopped).toBeLessThan(HOOK_BUDGET_MS);
    expect(medians.silent).toBeLessThan(HOOK_BUDGET_MS);
  }, TEST_TIMEOUT_MS);

  it("stores an event fired 1 second before the local server is up", async () => {
    const home = seeded();
    const { agent, installed } = await startAgentWithCapture(home);
    await stopServerOnly(home, agent);
    const { server } = readSavedConfig(home);
    const firedAt = performance.now();
    await fireHook(installed, home, hookEvent(0));
    await new Promise((resolveWait) => setTimeout(resolveWait, LATE_START_MS));
    expect(await portOpen(server.port)).toBe(false);
    const child = spawn(process.execPath, [cli, "serve"], { env: home.env, stdio: "ignore" });
    spawned.push(child);
    await waitFor(() => portOpen(server.port));
    expect(performance.now() - firedAt).toBeGreaterThanOrEqual(LATE_START_MS);
    await waitForRows(home, 1);
    expect(hookRows(home)).toBe(1);
  }, TEST_TIMEOUT_MS);

  it("keeps installed hooks working after stop and a new agent start", async () => {
    const home = seeded();
    const { agent, installed } = await startAgentWithCapture(home);
    await fireHook(installed, home, hookEvent(0));
    await waitForRows(home, 1);
    agent.stop();
    await agent.exit();
    stopHome(home);
    const next = start(home);
    await next.initialize();
    await fireHook(installed, home, hookEvent(1));
    await waitForRows(home, 2);
    expect(hookRows(home)).toBe(2);
  }, TEST_TIMEOUT_MS);

  it("makes no call to OpenAI when there is no key", async () => {
    const home = seeded();
    withPreload(home, { ONE_BRAIN_CAPTURE_SWEEP_INTERVAL_MS: SWEEP_MS, ONE_BRAIN_CAPTURE_IDLE_FLUSH_MS: SWEEP_MS });
    const { installed } = await startAgentWithCapture(home);
    for (let index = 0; index < BULK_EVENT_COUNT - 1; index += 1) await fireHook(installed, home, index % 2 === 0 ? promptEvent(index) : toolEvent(index));
    await fireHook(installed, home, { hook_event_name: "Stop", session_id: "capture-e2e" });
    await waitForRows(home, BULK_EVENT_COUNT);
    await new Promise((resolveWait) => setTimeout(resolveWait, SWEEP_SETTLE_MS));
    const hosts = fetchedHosts(home, serverPid(home));
    expect(hosts).toContain(PROBE_HOST);
    expect(hosts).not.toContain(OPENAI_HOST);
  }, TEST_TIMEOUT_MS);

  it("turns a decision stated in a prompt into a decision record while the queue timer runs", async () => {
    const home = seeded();
    const first = start(home);
    await first.initialize();
    first.stop();
    await first.exit();
    stopHome(home);
    writeSavedConfig(home, { ...readSavedConfig(home), extraction: true, openaiApiKey: "sk-placeholder" });
    const modelBodies: string[] = [];
    const model = createHttpServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        modelBodies.push(body);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          id: "cmpl-1",
          object: "chat.completion",
          created: 0,
          model: "test",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ facts: [], decisions: [FAKE_DECISION], tasks: [], conventions: [], entities: [], edges: [] }) } }],
        }));
      });
    });
    sockets.push(model);
    await new Promise<void>((resolveListen) => model.listen(0, LOOPBACK, resolveListen));
    withPreload(home, { ONE_BRAIN_TEST_MODEL_URL: `http://${LOOPBACK}:${(model.address() as AddressInfo).port}/v1/chat/completions` });
    const { installed } = await startAgentWithCapture(home);
    await fireHook(installed, home, { hook_event_name: "UserPromptSubmit", session_id: "decision-session", prompt: "We decided to deploy the API to Railway because it is the cheapest option we tried." });
    await waitForRows(home, 1, "hook.userpromptsubmit");
    await fireHook(installed, home, { hook_event_name: "Stop", session_id: "decision-session" });
    await waitFor(async () => queryDatabase<{ title: string }>(home, "select title from decisions").some((row) => row.title === FAKE_DECISION.title));
    expect(modelBodies.length).toBeGreaterThan(0);
    expect(fetchedHosts(home, serverPid(home))).toContain(OPENAI_HOST);
    await waitFor(async () => {
      const state = queryDatabase<{ open: number; sent: number }>(home, OUTBOX_STATE_SQL)[0];
      return state !== undefined && state.sent > 0 && state.open === 0;
    });
    const log = readFileSync(join(home.home, "logs", "server.log"), "utf8");
    expect(log).not.toMatch(/flush failed|queue run failed|40P01|deadlock/i);
  }, TEST_TIMEOUT_MS);

  it("cannot be reached from another address", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const { server } = readSavedConfig(home);
    expect(listeningAddresses(serverPid(home))).toEqual([`${LOOPBACK}:${server.port}`]);
    const lan = lanAddress();
    if (lan === undefined) console.info("This machine has no non-loopback IPv4 address, so the connect-from-another-address check was skipped.");
    else {
      const open = createServer();
      sockets.push(open);
      await new Promise<void>((resolveListen) => open.listen(0, "0.0.0.0", resolveListen));
      expect(await reaches(lan, (open.address() as AddressInfo).port)).toBe(true);
      expect(await reaches(lan, server.port)).toBe(false);
    }
  }, TEST_TIMEOUT_MS);

  it("refuses a hook request with no token or a revoked token, and stores nothing", async () => {
    const home = seeded();
    const { installed } = await startAgentWithCapture(home);
    const hookUrl = `${installed.mcpUrl.replace(/\/mcp$/, "")}/hook`;
    const post = async (token: string | undefined) =>
      (await fetch(hookUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(hookEvent(0, "CaptureE2e")),
      })).status;
    expect(await post(installed.token)).toBe(204);
    expect(await post(undefined)).toBe(401);
    expect(queryDatabase(home, "update hook_tokens set revoked_at = now() returning id")).toHaveLength(1);
    expect(await post(installed.token)).toBe(401);
    expect(hookRows(home, "hook.capturee2e")).toBe(1);
  }, TEST_TIMEOUT_MS);

  it("stores an event on a machine with no jq", async () => {
    const home = seeded();
    const { installed } = await startAgentWithCapture(home);
    const bin = join(home.root, "bin");
    mkdirSync(bin);
    for (const tool of ["bash", "cat", "curl", "date", "mkdir", "dirname", "printf"]) {
      symlinkSync(execFileSync("which", [tool], { encoding: "utf8" }).trim(), join(bin, tool));
    }
    expect(existsSync(join(bin, "jq"))).toBe(false);
    await fireHook(installed, home, hookEvent(0), { PATH: bin });
    await waitForRows(home, 1);
    expect(hookRows(home)).toBe(1);
  }, TEST_TIMEOUT_MS);
});
