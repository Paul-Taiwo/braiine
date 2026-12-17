import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, makeHome, TEST_TIMEOUT_MS } from "./e2e-support.js";

const packageDir = resolve(__dirname, "..");
const { version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version: string };

function listing(root: string): string[] {
  const entries = readdirSync(root, { recursive: true, encoding: "utf8" }).sort();
  return entries.map((entry) => {
    const stat = lstatSync(join(root, entry));
    return `${entry} ${stat.size} ${stat.mtimeMs}`;
  });
}

function makeWritable(root: string): void {
  chmodSync(root, 0o755);
  for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const path = join(root, entry);
    if (!lstatSync(path).isSymbolicLink()) chmodSync(path, 0o755);
  }
}

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("one-brain bundle", () => {
  let tmp = "";
  const harness = createHarness();

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "one-brain-e2e-"));
  });

  afterAll(async () => {
    await harness.cleanup();
    if (!tmp) return;
    makeWritable(tmp);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("runs, writes and searches from a read-only install with install scripts off", async () => {
    execFileSync("npm", ["pack", "--ignore-scripts=false", "--pack-destination", tmp], { cwd: packageDir, stdio: "pipe" });
    const tarball = join(tmp, `one-brain-${version}.tgz`);
    execFileSync("npm", ["install", "--ignore-scripts", "--prefix", tmp, tarball], { stdio: "pipe" });
    const modules = join(tmp, "node_modules");
    makeWritable(modules);
    execFileSync("chmod", ["-R", "a-w", modules]);

    const before = listing(modules);
    const env = { PATH: process.env.PATH, HOME: join(tmp, "no-home") };
    const output = execFileSync(join(modules, ".bin", "one-brain"), ["--version"], { env, encoding: "utf8" });

    expect(output.trim()).toBe(version);

    const agent = harness.start(harness.track(makeHome()), join(modules, "one-brain", "dist", "cli.cjs"));
    await agent.initialize();
    await agent.write("fact-1");
    expect(await agent.searchUntilFound()).toContain("Railway");
    agent.expectOnlyMcpOnStdout();
    expect(listing(modules)).toEqual(before);
  }, TEST_TIMEOUT_MS);
});
