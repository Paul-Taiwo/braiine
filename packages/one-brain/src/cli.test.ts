import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { ensureHome, NO_SETUP_MESSAGE, paths } from "./home.js";

const WINDOWS_MESSAGE = "Windows is not supported yet";
const NODE = "22.12.0";
const OLD_NODE = "20.11.1";
const PRIVATE_DIR_MODE = 0o700;
const LOOSE_MODE = 0o755;
const SCRIPT_MODE = 0o755;
const PERMISSION_BITS = 0o777;
const WORD_BREAK = /[\s,]+/;
const OVERLONG_NAME_BYTES = 300;
const COMMAND_LIMIT_MS = 30_000;

const mocks = vi.hoisted(() => ({
  ensureReady: vi.fn(),
  ensurePg0: vi.fn(),
  ensurePrismaRuntime: vi.fn(),
}));

vi.mock("./database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./database.js")>()),
  ensureReady: mocks.ensureReady,
}));

vi.mock("./pg0.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pg0.js")>()),
  ensurePg0: mocks.ensurePg0,
}));

vi.mock("./runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime.js")>()),
  ensurePrismaRuntime: mocks.ensurePrismaRuntime,
}));

describe("the command dispatch", () => {
  const savedHome = process.env.ONE_BRAIN_HOME;
  let root = "";
  let out = "";
  let err = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "one-brain-cli-"));
    process.env.ONE_BRAIN_HOME = join(root, ".one-brain");
    out = "";
    err = "";
    mocks.ensureReady.mockRejectedValue(new Error("stopped before the work"));
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.ONE_BRAIN_HOME;
    else process.env.ONE_BRAIN_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("prints the command list and exits 0 for help", async () => {
    for (const argument of ["help", "--help", "-h"]) {
      out = "";
      expect(await main([argument], "linux", NODE)).toBe(0);
      expect(out).not.toMatch(/\bserve\b/);
      for (const command of ["mcp", "setup", "status", "stop"]) expect(out).toContain(command);
    }
  });

  it("exits 1 and prints the command list to standard error for an unknown command", async () => {
    expect(await main(["nonsense"], "linux", NODE)).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("status");
    expect(err).not.toMatch(/\bserve\b/);
  });

  it("refuses to run on Windows, for every command, before touching anything", async () => {
    for (const command of ["status", "stop", "mcp", "serve", "prepare", "setup", "help", "nonsense"]) {
      err = "";
      expect(await main([command], "win32", NODE)).toBe(1);
      expect(err).toContain(WINDOWS_MESSAGE);
      expect(out).toBe("");
    }
    expect(await main([], "win32", NODE)).toBe(1);
    expect(existsSync(process.env.ONE_BRAIN_HOME ?? "")).toBe(false);
  });

  it("refuses a Node older than 22, for every command, before touching anything", async () => {
    for (const command of ["status", "stop", "mcp", "serve", "prepare", "setup", "help", "--version"]) {
      expect(await main([command], "linux", OLD_NODE)).toBe(1);
    }
    expect(await main([], "linux", OLD_NODE)).toBe(1);
    expect(out).toBe("");
    expect(mocks.ensureReady).not.toHaveBeenCalled();
    expect(existsSync(process.env.ONE_BRAIN_HOME ?? "")).toBe(false);
  });

  function addPg0(): void {
    ensureHome();
    mkdirSync(join(paths.pg0Bin(), ".."), { recursive: true });
    writeFileSync(paths.pg0Bin(), "");
  }

  it.each([[[]], [["setup"]]])("says it is setting up before first-time work: %j", async (argv) => {
    await expect(main(argv, "linux", NODE)).rejects.toThrow("stopped before the work");
    expect(out).not.toBe("");
  });

  it.each([[[]], [["setup"]]])("says nothing extra once pg0 is there, even with no Prisma runtime: %j", async (argv) => {
    addPg0();
    await expect(main(argv, "linux", NODE)).rejects.toThrow("stopped before the work");
    expect(out).toBe("");
  });

  it("never prints the setting-up line from mcp", async () => {
    await expect(main(["mcp"], "linux", NODE)).rejects.toThrow("stopped before the work");
    expect(out).toBe("");
  });

  function runCommand(command: string, home: string) {
    return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "cli.ts"), command], {
      env: { ...process.env, ONE_BRAIN_HOME: home },
      input: "",
      encoding: "utf8",
      timeout: COMMAND_LIMIT_MS,
    });
  }

  it("prints a refused home as one plain line and exits non-zero, for every command", () => {
    const loose = join(root, "loose");
    const ran = join(root, "pg0-ran");
    mkdirSync(join(loose, "bin"), { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileSync(join(loose, "bin", "pg0"), `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 1\n`, { mode: SCRIPT_MODE });
    chmodSync(loose, LOOSE_MODE);
    const link = join(root, "link-loose");
    symlinkSync(loose, link);
    for (const command of ["setup", "mcp", "status", "stop", "serve"]) {
      const run = runCommand(command, link);
      expect(run.status, command).toBe(1);
      expect(run.stderr.trim().split("\n"), command).toEqual([expect.stringContaining(realpathSync(loose))]);
    }
    expect(existsSync(ran)).toBe(false);
  });

  it("prints a home path that cannot lead to a folder as one plain line and exits non-zero", () => {
    const file = join(root, "file");
    writeFileSync(file, "");
    const dangling = join(root, "dangling");
    symlinkSync(join(root, "missing"), dangling);
    for (const [home, named] of [[join(file, "home"), file], [dangling, dangling]] as const) {
      for (const command of ["status", "stop"]) {
        const run = runCommand(command, home);
        expect(run.status, `${command} ${home}`).toBe(1);
        const lines = run.stderr.trim().split("\n");
        expect(lines, `${command} ${home}`).toHaveLength(1);
        expect(lines[0]?.split(WORD_BREAK), `${command} ${home}`).toContain(named);
      }
    }
  });

  it("prints a home the system cannot make or check as one plain line with the system's reason, and exits non-zero", () => {
    const home = join(root, "x".repeat(OVERLONG_NAME_BYTES));
    for (const command of ["status", "stop"]) {
      const run = runCommand(command, home);
      expect(run.status, command).toBe(1);
      expect(run.stderr.trim().split("\n"), command).toEqual([expect.stringContaining("ENAMETOOLONG")]);
      expect(run.stderr, command).toContain(home);
    }
  });

  it("answers status, stop and serve with no setup as before, and leaves a private home behind", () => {
    const expected = [
      { command: "status", status: 0, stdout: [NO_SETUP_MESSAGE], stderr: [""] },
      { command: "stop", status: 0, stdout: [expect.stringMatching(/\S/)], stderr: [""] },
      { command: "serve", status: 1, stdout: [""], stderr: [NO_SETUP_MESSAGE] },
    ];
    for (const { command, status, stdout, stderr } of expected) {
      const home = join(root, `fresh-${command}`);
      const run = runCommand(command, home);
      expect(run.status, command).toBe(status);
      expect(run.stdout.trim().split("\n"), command).toEqual(stdout);
      expect(run.stderr.trim().split("\n"), command).toEqual(stderr);
      expect(statSync(home).mode & PERMISSION_BITS, command).toBe(PRIVATE_DIR_MODE);
    }
  });

  it("runs prepare while holding the set-up lock", async () => {
    const held: boolean[] = [];
    mocks.ensurePg0.mockImplementation(async () => held.push(existsSync(paths.lock())));
    mocks.ensurePrismaRuntime.mockImplementation(async () => held.push(existsSync(paths.lock())));
    expect(await main(["prepare"], "linux", NODE)).toBe(0);
    expect(held).toEqual([true, true]);
  });
});
