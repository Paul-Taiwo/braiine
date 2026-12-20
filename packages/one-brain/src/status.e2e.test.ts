import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, createHarness, makeHome, queryDatabase, readSavedConfig, socketOf, TEST_TIMEOUT_MS, type Home } from "./e2e-support.js";
import { findFreePort } from "./pg0.js";
import { connectLines } from "./setup.js";

const CURL_MISSING_LINE = "curl is missing, so auto-capture cannot run";
const OTHER_INSTANCE = "other";
const COMMAND_TIMEOUT_MS = 120_000;

function run(home: Home, args: string[], env: NodeJS.ProcessEnv = home.env) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", input: "", timeout: COMMAND_TIMEOUT_MS });
}

function stateOf(output: string, subject: string): string {
  const line = output.split("\n").find((candidate) => candidate.startsWith(subject));
  if (!line) throw new Error(`No ${subject} line in: ${output}`);
  return /running/.test(line) ? "running" : /stopped/.test(line) ? "stopped" : "unknown";
}

function countOf(output: string, label: string): number {
  const match = new RegExp(`${label}: (\\d+)`).exec(output);
  if (!match) throw new Error(`No ${label} count in: ${output}`);
  return Number(match[1]);
}

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("the status, stop and bare commands", () => {
  const harness = createHarness();
  const { track, start, seeded, stopHome, databaseRunning, answersHealth, saveSeed } = harness;
  const extraRoots: string[] = [];
  const otherInstances: { pg0: string; env: NodeJS.ProcessEnv }[] = [];

  function otherInfo(instance: { pg0: string; env: NodeJS.ProcessEnv }): { running: boolean } {
    return JSON.parse(execFileSync(instance.pg0, ["info", "--name", OTHER_INSTANCE, "-o", "json"], { env: instance.env, encoding: "utf8" })) as { running: boolean };
  }

  beforeAll(harness.build);
  afterEach(async () => {
    const failures: unknown[] = [];
    for (const instance of otherInstances.splice(0)) {
      try {
        execFileSync(instance.pg0, ["stop", "--name", OTHER_INSTANCE], { env: instance.env, stdio: "pipe" });
        expect(otherInfo(instance).running).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const root of extraRoots.splice(0)) rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
    if (failures.length > 0) throw new AggregateError(failures, "Stopping the second database failed.");
  });
  afterAll(harness.dispose);

  it("status starts nothing", async () => {
    const home = track(makeHome());
    const agent = start(home);
    await agent.initialize();
    saveSeed(home);
    agent.stop();
    await agent.exit();
    stopHome(home);
    const result = run(home, ["status"]);
    expect(result.status).toBe(0);
    expect(databaseRunning(home)).toBe(false);
    expect(await answersHealth(home)).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("reports the database and server as stopped after stop, and running after an agent starts", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const running = run(home, ["status"]).stdout;
    expect([stateOf(running, "The database"), stateOf(running, "The local server")]).toEqual(["running", "running"]);
    agent.stop();
    await agent.exit();
    const stopped = run(home, ["stop"]);
    expect(stopped.status).toBe(0);
    expect(stopped.stdout.trim().split("\n")).toHaveLength(1);
    expect(existsSync(socketOf(home))).toBe(false);
    const after = run(home, ["status"]).stdout;
    expect([stateOf(after, "The database"), stateOf(after, "The local server")]).toEqual(["stopped", "stopped"]);
  }, TEST_TIMEOUT_MS);

  it("status counts only current records", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    await agent.write("fact-1");
    await agent.write("fact-2");
    await agent.call("brain_record_decision", { id: "decision-1", title: "Use Railway for the API" });
    await agent.call("brain_record_decision", { id: "decision-2", title: "Use Postgres for storage" });
    await agent.call("brain_record_task", { id: "task-1", title: "Move the API to Railway", status: "open" });
    await agent.call("brain_record_task", { id: "task-2", title: "Add the nightly backup", status: "open" });
    const counts = () => {
      const output = run(home, ["status"]).stdout;
      return [countOf(output, "Facts"), countOf(output, "Decisions"), countOf(output, "Tasks")];
    };
    expect(counts()).toEqual([2, 2, 2]);
    await agent.call("brain_record_decision", { id: "decision-1", title: "Use Railway for the API", status: "archived", expectedRevision: 1 });
    await agent.call("brain_record_task", { id: "task-1", title: "Move the API to Railway", status: "archived", expectedRevision: 1 });
    queryDatabase(home, "UPDATE facts SET archived_at = now() WHERE id = 'fact-1' RETURNING id");
    expect(counts()).toEqual([1, 1, 1]);
  }, TEST_TIMEOUT_MS);

  it("says curl is missing when it is not on the PATH", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const bare = mkdtempSync(join(tmpdir(), "one-brain-path-"));
    extraRoots.push(bare);
    symlinkSync(process.execPath, join(bare, "node"));
    mkdirSync(join(bare, "curl"));
    const result = run(home, ["status"], { ...home.env, PATH: bare });
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")).toContain(CURL_MISSING_LINE);
  }, TEST_TIMEOUT_MS);

  it("the bare command asks nothing and prints the connect lines when there is no terminal", async () => {
    const home = seeded();
    expect(existsSync(join(home.home, "config.json"))).toBe(false);
    const result = run(home, []);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(connectLines().join("\n"));
    const saved = readSavedConfig(home);
    expect([saved.search.mode, saved.email, saved.extraction]).toEqual(["text", null, false]);
    expect(databaseRunning(home)).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("stop leaves another program on the same machine alone", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const root = mkdtempSync(join(tmpdir(), "one-brain-other-pg0-"));
    extraRoots.push(root);
    mkdirSync(join(root, "pg0"));
    const instance = { pg0: join(home.home, "bin", "pg0"), env: { ...process.env, PG0_HOME: join(root, "pg0") } };
    otherInstances.push(instance);
    execFileSync(instance.pg0, ["start", "--name", OTHER_INSTANCE, "--port", String(await findFreePort()), "--username", "other", "--database", "other"], {
      env: { ...instance.env, PG0_PASSWORD: "other" },
      stdio: "pipe",
    });
    expect(otherInfo(instance).running).toBe(true);
    agent.stop();
    await agent.exit();
    const result = run(home, ["stop"]);
    expect(result.status).toBe(0);
    expect(databaseRunning(home)).toBe(false);
    expect(otherInfo(instance).running).toBe(true);
  }, TEST_TIMEOUT_MS);
});
