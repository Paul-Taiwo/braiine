import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, createHarness, makeHome, packageDir, TEST_TIMEOUT_MS } from "./e2e-support.js";
import { findFreePort } from "./pg0.js";

const installScript = resolve(packageDir, "..", "..", "install.sh");
const postinstall = join(packageDir, "postinstall.mjs");
const RECORD_ARGS = 'echo "$@" >> "$RECORD"';
const GROUP_AND_OTHERS = 0o077;

type Fakes = { bin: string; record: string };

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("the install paths", () => {
  const harness = createHarness();
  const roots: string[] = [];

  function temp(): string {
    const root = mkdtempSync(join(tmpdir(), "one-brain-install-e2e-"));
    roots.push(root);
    return root;
  }

  function fakeCommand(bin: string, name: string, body: string): void {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }

  function fakes(commands: Record<string, string>): Fakes {
    const root = temp();
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const [name, body] of Object.entries(commands)) fakeCommand(bin, name, body);
    return { bin, record: join(root, "record") };
  }

  function runInstallScript({ bin, record }: Fakes) {
    return spawnSync("/bin/sh", [installScript], { env: { PATH: bin, RECORD: record }, encoding: "utf8", input: "" });
  }

  function recorded(record: string): string {
    return existsSync(record) ? readFileSync(record, "utf8") : "";
  }

  function layoutAsDependency(withBundle: boolean): string {
    const folder = join(temp(), "node_modules", "one-brain");
    mkdirSync(folder, { recursive: true });
    cpSync(postinstall, join(folder, "postinstall.mjs"));
    if (withBundle) {
      cpSync(join(packageDir, "package.json"), join(folder, "package.json"));
      cpSync(join(packageDir, "dist"), join(folder, "dist"), { recursive: true });
    }
    return folder;
  }

  function runPostinstall(cwd: string, env: NodeJS.ProcessEnv) {
    return spawnSync(process.execPath, ["postinstall.mjs"], { cwd, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  }

  beforeAll(harness.build);
  afterEach(async () => {
    await harness.cleanup();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  afterAll(harness.dispose);

  it("postinstall never fails the install, even with no network", async () => {
    const folder = layoutAsDependency(true);
    const home = makeHome();
    harness.track(home);
    const closedPort = await findFreePort();
    const preload = join(temp(), "no-network.cjs");
    writeFileSync(preload, `const real = globalThis.fetch;\nglobalThis.fetch = (url, options) => real("http://127.0.0.1:${closedPort}/x", options);\n`);
    const result = runPostinstall(folder, { ...home.env, NODE_OPTIONS: `--require ${preload}` });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(existsSync(join(home.home, "bin", "pg0"))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("postinstall leaves the home alone when it runs as root", async () => {
    const folder = layoutAsDependency(true);
    const home = makeHome();
    harness.track(home);
    const closedPort = await findFreePort();
    const preload = join(temp(), "as-root.cjs");
    writeFileSync(preload, `process.getuid = () => 0;\nconst real = globalThis.fetch;\nglobalThis.fetch = (url, options) => real("http://127.0.0.1:${closedPort}/x", options);\n`);
    const result = runPostinstall(folder, { ...home.env, NODE_OPTIONS: `--require ${preload}` });
    expect(result.status).toBe(0);
    expect(existsSync(home.home)).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("prepare on a fresh home leaves the folder, its logs and the log files private", () => {
    const home = harness.track(makeHome());
    const result = spawnSync(process.execPath, [cli, "prepare"], { env: home.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const logs = join(home.home, "logs");
    const unreadableByOthers = (path: string) => (statSync(path).mode & GROUP_AND_OTHERS) === 0;
    expect(unreadableByOthers(home.home)).toBe(true);
    expect(unreadableByOthers(logs)).toBe(true);
    expect(readdirSync(logs).length).toBeGreaterThan(0);
    for (const file of readdirSync(logs)) expect(unreadableByOthers(join(logs, file))).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("postinstall does nothing inside the workspace", () => {
    const home = makeHome();
    harness.track(home);
    rmSync(home.home, { recursive: true, force: true });
    const result = runPostinstall(packageDir, home.env);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
    expect(existsSync(home.home)).toBe(false);
  });

  it("postinstall exits 0 when the bundle is missing", () => {
    const folder = layoutAsDependency(false);
    const home = makeHome();
    harness.track(home);
    const result = runPostinstall(folder, home.env);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
    expect(existsSync(home.home)).toBe(false);
  });

  it("install.sh stops with a clear message when Node is older than 22", () => {
    const setup = fakes({ node: 'echo v20.0.0', npm: RECORD_ARGS });
    const result = runInstallScript(setup);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Node 22");
    expect(recorded(setup.record)).toBe("");
  });

  it("install.sh stops when npm is missing", () => {
    const setup = fakes({ node: 'echo v22.1.0' });
    const result = runInstallScript(setup);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm");
  });

  it("install.sh installs, then prints the next command without running it", () => {
    const setup = fakes({ node: 'echo v22.1.0', npm: RECORD_ARGS, "one-brain": RECORD_ARGS });
    const result = runInstallScript(setup);
    expect(result.status).toBe(0);
    expect(recorded(setup.record)).toBe("install -g one-brain\n");
    expect(result.stdout).toMatch(/^one-brain$/m);
  });

  it("install.sh never calls sudo, even when npm fails", () => {
    const setup = fakes({ node: 'echo v22.1.0', npm: `${RECORD_ARGS}\nexit 1`, sudo: 'echo sudo >> "$RECORD"' });
    const result = runInstallScript(setup);
    expect(result.status).not.toBe(0);
    expect(recorded(setup.record)).not.toContain("sudo");
    expect(recorded(setup.record)).toContain("install -g one-brain");
  });

  it("install.sh parses under dash when dash is installed", () => {
    const dash = spawnSync("sh", ["-c", "command -v dash"], { encoding: "utf8" }).stdout.trim();
    if (dash === "") return;
    expect(spawnSync(dash, ["-n", installScript]).status).toBe(0);
  });

  it("first run finishes what a skipped postinstall left out", async () => {
    const packs = temp();
    const packed = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packs], { cwd: packageDir, encoding: "utf8" });
    const [{ filename }] = JSON.parse(packed) as { filename: string }[];
    const prefix = temp();
    writeFileSync(join(prefix, "package.json"), "{}");
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", join(packs, filename)], { cwd: prefix, stdio: "pipe" });
    const installedCli = join(prefix, "node_modules", "one-brain", "dist", "cli.cjs");
    const home = harness.track(makeHome());
    expect(existsSync(home.home)).toBe(false);
    const agent = harness.start(home, installedCli);
    await agent.initialize();
    await agent.write("fact-1");
    expect(await agent.searchUntilFound()).toContain("Railway");
    expect(existsSync(join(home.home, "bin", "pg0"))).toBe(true);
    agent.expectOnlyMcpOnStdout();
  }, TEST_TIMEOUT_MS);
});
