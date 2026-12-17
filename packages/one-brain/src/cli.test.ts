import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { paths } from "./home.js";

const WINDOWS_MESSAGE = "Windows is not supported yet";
const NODE = "22.12.0";
const OLD_NODE = "20.11.1";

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

  it("runs prepare while holding the set-up lock", async () => {
    const held: boolean[] = [];
    mocks.ensurePg0.mockImplementation(async () => held.push(existsSync(paths.lock())));
    mocks.ensurePrismaRuntime.mockImplementation(async () => held.push(existsSync(paths.lock())));
    expect(await main(["prepare"], "linux", NODE)).toBe(0);
    expect(held).toEqual([true, true]);
  });
});
