import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { databaseUrl } from "./env.js";
import type { LocalConfig } from "./home.js";
import { findFreePort } from "./pg0.js";
import { askSocket } from "./test-support.js";

export const packageDir = resolve(__dirname, "..");
export const cli = join(packageDir, "dist", "cli.cjs");
const REQUEST_TIMEOUT_MS = 170_000;
export const TEST_TIMEOUT_MS = 180_000;
const SEARCH_ATTEMPTS = 40;
const SEARCH_WAIT_MS = 250;
const EXIT_WAIT_MS = 10_000;
const SETUP_TIMEOUT_MS = 600_000;
const PTY_SHELL_BSD = 'cat | script -q /dev/null "$@"';
const PTY_SHELL_LINUX = 'cat | script -qec "$*" /dev/null';
const PROMPT_POLL_MS = 100;
const SOCKET_FILE = "server.sock";
const PRIVATE_DIR_MODE = 0o700;
const HEALTH_TIMEOUT_MS = 1000;
const QUERY_SCRIPT = `const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient({ log: [] });
prisma.$queryRawUnsafe(process.argv[1])
  .then((rows) => process.stdout.write(JSON.stringify(rows)))
  .finally(() => prisma.$disconnect());`;
export const FACT_TEXT = "We deploy the API to Railway from the main branch";

export type Message = { jsonrpc?: string; id?: number; result?: { content?: { text: string }[]; tools?: { name: string }[]; isError?: boolean }; error?: unknown };

export type Home = { root: string; home: string; env: NodeJS.ProcessEnv };

export function makeHome(extraEnv: NodeJS.ProcessEnv = {}): Home {
  const root = mkdtempSync(join(tmpdir(), "ob-e2e-"));
  const home = join(root, ".one-brain");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });
  return { root, home, env: { PATH: process.env.PATH, HOME: userHome, ONE_BRAIN_HOME: home, ...extraEnv } };
}

export function socketOf(home: Home): string {
  return join(realpathSync(home.home), SOCKET_FILE);
}

export function readSavedConfig(home: Home): LocalConfig {
  return JSON.parse(readFileSync(join(home.home, "config.json"), "utf8")) as LocalConfig;
}

export class Agent {
  readonly child: ChildProcess;
  readonly lines: string[] = [];
  readonly invalidLines: string[] = [];
  stderr = "";
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number, (message: Message) => void>();

  constructor(home: Home, entry: string = cli) {
    this.child = spawn(process.execPath, [entry, "mcp"], { env: home.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk.toString()));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
  }

  private onStdout(text: string): void {
    this.buffer += text;
    const parts = this.buffer.split("\n");
    this.buffer = parts.pop() ?? "";
    for (const line of parts.filter((part) => part.length > 0)) {
      this.lines.push(line);
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        this.invalidLines.push(line);
        continue;
      }
      if (message.id !== undefined) this.waiting.get(message.id)?.(message);
    }
  }

  request(method: string, params: unknown): Promise<Message> {
    const id = this.nextId++;
    return new Promise<Message>((resolveRequest, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer to ${method}. stderr: ${this.stderr}`)), REQUEST_TIMEOUT_MS);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        resolveRequest(message);
      });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(): Promise<void> {
    const answer = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-e2e", version: "0" },
    });
    expect(answer.error).toBeUndefined();
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async call(name: string, args: unknown): Promise<string> {
    const answer = await this.request("tools/call", { name, arguments: args });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.isError).not.toBe(true);
    return answer.result?.content?.[0]?.text ?? "";
  }

  async toolNames(): Promise<string[]> {
    const answer = await this.request("tools/list", {});
    return (answer.result?.tools ?? []).map((tool) => tool.name);
  }

  async write(id: string, text: string = FACT_TEXT): Promise<string> {
    return this.call("brain_upsert_fact", { id, key: `deploy.target.${id}`, valueJson: { value: text }, confidence: 0.9 });
  }

  async searchUntilFound(): Promise<string> {
    let text = "";
    for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt += 1) {
      text = await this.call("brain_search", { query: "where do we deploy the API" });
      if (text.includes("Railway")) return text;
      await new Promise((resolveWait) => setTimeout(resolveWait, SEARCH_WAIT_MS));
    }
    return text;
  }

  expectOnlyMcpOnStdout(): void {
    expect(this.invalidLines).toEqual([]);
    expect(this.buffer).toBe("");
    expect(this.lines.length).toBeGreaterThan(0);
    for (const line of this.lines) expect((JSON.parse(line) as Message).jsonrpc).toBe("2.0");
  }

  stop(): void {
    this.child.kill("SIGTERM");
  }

  async exit(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<void>((resolveExit) => this.child.once("exit", () => resolveExit()));
    const timer = setTimeout(() => this.child.kill("SIGKILL"), EXIT_WAIT_MS);
    await exited;
    clearTimeout(timer);
  }
}


export type SetupStep = { prompt: string; reply: string };

export type SetupResult = { output: string; status: number | null };

export class SetupSession {
  private readonly child: ChildProcess;
  private output = "";
  readonly done: Promise<SetupResult>;
  finished = false;

  constructor(home: Home) {
    const command = process.platform === "linux" ? PTY_SHELL_LINUX : PTY_SHELL_BSD;
    this.child = spawn("sh", ["-c", command, "sh", process.execPath, cli, "setup"], { env: home.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.output += chunk.toString();
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.output += chunk.toString();
    });
    this.done = new Promise<SetupResult>((resolveDone, reject) => {
      const timer = setTimeout(() => {
        this.kill();
        reject(new Error(`one-brain setup did not finish. Output: ${this.output}`));
      }, SETUP_TIMEOUT_MS);
      this.child.once("exit", (status) => {
        clearTimeout(timer);
        this.finished = true;
        resolveDone({ output: this.output, status });
      });
    });
  }

  async seen(prompt: string, from = 0): Promise<number> {
    for (;;) {
      const at = this.output.indexOf(prompt, from);
      if (at !== -1) return at + prompt.length;
      if (this.finished) throw new Error(`setup ended before "${prompt}". Output: ${this.output}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, PROMPT_POLL_MS));
    }
  }

  reply(line: string): void {
    this.child.stdin?.write(`${line}\n`);
  }

  closeInput(): void {
    this.child.stdin?.end();
  }

  kill(): void {
    if (this.child.pid === undefined || this.finished) return;
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
}

export async function runSetupCommand(home: Home, steps: SetupStep[]): Promise<SetupResult> {
  const session = new SetupSession(home);
  try {
    let from = 0;
    for (const step of steps) {
      from = await session.seen(step.prompt, from);
      session.reply(step.reply);
    }
    session.closeInput();
    return await session.done;
  } finally {
    session.kill();
  }
}

export function runSetupWithoutTerminal(home: Home): SetupResult {
  const result = spawnSync(process.execPath, [cli, "setup"], { env: home.env, encoding: "utf8", input: "" });
  return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

export function queryDatabase<T>(home: Home, sql: string): T[] {
  const dbPackage = join(packageDir, "..", "db", "package.json");
  const prismaClient = createRequire(dbPackage).resolve("@prisma/client");
  const script = QUERY_SCRIPT.replace('require("@prisma/client")', `require(${JSON.stringify(prismaClient)})`);
  const output = execFileSync(process.execPath, ["-e", script, sql], {
    env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl(readSavedConfig(home)) },
    encoding: "utf8",
  });
  return JSON.parse(output) as T[];
}

export function createHarness() {
  let seed = "";
  let homes: Home[] = [];
  let agents: Agent[] = [];
  const sockets: Server[] = [];
  const spawned: ChildProcess[] = [];

  function track(home: Home): Home {
    homes.push(home);
    return home;
  }

  function start(home: Home, entry: string = cli): Agent {
    const agent = new Agent(home, entry);
    agents.push(agent);
    return agent;
  }

  function seeded(extraEnv: NodeJS.ProcessEnv = {}): Home {
    if (!existsSync(join(seed, "bin", "pg0"))) throw new Error("The first test did not leave a seed, so this test cannot start.");
    const home = track(makeHome(extraEnv));
    mkdirSync(home.home, { mode: PRIVATE_DIR_MODE });
    mkdirSync(join(home.home, "bin"), { recursive: true });
    mkdirSync(join(home.home, "runtime"), { recursive: true });
    cpSync(join(seed, "bin", "pg0"), join(home.home, "bin", "pg0"));
    cpSync(join(seed, "runtime", "prisma"), join(home.home, "runtime", "prisma"), { recursive: true });
    for (const folder of [join("runtime", "embed"), "models"]) {
      if (existsSync(join(seed, folder))) cpSync(join(seed, folder), join(home.home, folder), { recursive: true });
    }
    return home;
  }

  function stopHome(home: Home): void {
    execFileSync(process.execPath, [cli, "stop"], { env: home.env, stdio: "pipe" });
  }

  function databaseRunning(home: Home): boolean {
    const output = execFileSync(join(home.home, "bin", "pg0"), ["info", "--name", "local", "-o", "json"], {
      env: { ...process.env, PG0_HOME: join(home.home, "pg0") },
      encoding: "utf8",
    });
    return (JSON.parse(output) as { running: boolean }).running;
  }

  async function answersHealth(home: Home): Promise<boolean> {
    try {
      return (await askSocket(socketOf(home), "/healthz", { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })).status === 200;
    } catch {
      return false;
    }
  }

  async function waitFor(condition: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt += 1) {
      if (await condition()) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, SEARCH_WAIT_MS));
    }
    throw new Error("The condition never became true.");
  }

  function writeSavedConfig(home: Home, config: LocalConfig): void {
    mkdirSync(home.home, { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileSync(join(home.home, "config.json"), JSON.stringify(config));
  }

  async function plainConfig(): Promise<LocalConfig> {
    return {
      version: 1,
      email: null,
      userId: "00000000-0000-4000-8000-000000000001",
      tenantId: "00000000-0000-4000-8000-000000000002",
      search: { mode: "text", vectorsBy: "deterministic", generation: 1 },
      extraction: false,
      openaiApiKey: null,
      database: { port: await findFreePort(), password: "unused" },
      migratedWith: null,
    };
  }

  function saveSeed(home: Home): void {
    mkdirSync(join(seed, "bin"), { recursive: true });
    mkdirSync(join(seed, "runtime"), { recursive: true });
    cpSync(join(home.home, "bin", "pg0"), join(seed, "bin", "pg0"));
    cpSync(join(home.home, "runtime", "prisma"), join(seed, "runtime", "prisma"), { recursive: true });
  }

  function saveEmbedSeed(home: Home): void {
    for (const folder of [join("runtime", "embed"), "models"]) {
      if (existsSync(join(home.home, folder))) cpSync(join(home.home, folder), join(seed, folder), { recursive: true });
    }
  }

  function build(): void {
    execFileSync(process.execPath, ["build.mjs"], { cwd: packageDir, stdio: "pipe" });
    seed = mkdtempSync(join(tmpdir(), "one-brain-mcp-seed-"));
  }

  async function cleanup(): Promise<void> {
    const failures: unknown[] = [];
    for (const agent of agents) agent.stop();
    await Promise.all(agents.map((agent) => agent.exit()));
    agents = [];
    for (const child of spawned.splice(0)) child.kill("SIGKILL");
    for (const socket of sockets.splice(0)) {
      try {
        await new Promise((resolveClose) => socket.close(resolveClose));
      } catch (error) {
        failures.push(error);
      }
    }
    for (const home of homes) {
      try {
        if (existsSync(join(home.home, "config.json"))) execFileSync(process.execPath, [cli, "stop"], { env: home.env, stdio: "pipe" });
      } catch (error) {
        failures.push(error);
      } finally {
        rmSync(home.root, { recursive: true, force: true });
      }
    }
    homes = [];
    if (failures.length > 0) throw new AggregateError(failures, "Cleaning up a test home failed.");
  }

  function dispose(): void {
    if (seed) rmSync(seed, { recursive: true, force: true });
  }

  return { sockets, spawned, track, start, seeded, stopHome, databaseRunning, answersHealth, waitFor, writeSavedConfig, plainConfig, saveSeed, saveEmbedSeed, build, cleanup, dispose };
}
