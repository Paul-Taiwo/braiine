import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ensureHome, HomeRefusedError, homeDir, paths, readConfig, vectorsByFor, writeConfig, type LocalConfig } from "./home.js";
import { runMcp, startServerOrCarryOn } from "./mcp.js";
import { listenAsServer } from "./test-support.js";

const mocks = vi.hoisted(() => ({
  ensureReady: vi.fn(),
  startStdioServer: vi.fn(),
  watchConfig: vi.fn(),
  linkSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  linkSync: mocks.linkSync,
}));

vi.mock("./database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./database.js")>()),
  ensureReady: mocks.ensureReady,
}));

vi.mock("./server.js", () => ({ startStdioServer: mocks.startStdioServer }));

vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  watchConfig: mocks.watchConfig,
}));

function textConfig(): LocalConfig {
  return {
    version: 1,
    email: null,
    userId: "00000000-0000-4000-8000-000000000001",
    tenantId: "00000000-0000-4000-8000-000000000002",
    search: { mode: "text", vectorsBy: "deterministic", generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: "unused" },
    migratedWith: null,
  };
}

function localSearchConfig(): LocalConfig {
  return { ...textConfig(), search: { mode: "local", vectorsBy: vectorsByFor("local"), generation: 1 } };
}

const PRIVATE_DIR_MODE = 0o700;
const LOOSE_MODE = 0o755;
const SCRIPT_MODE = 0o755;

const EMBED_KEYS = ["LOCAL_EMBEDDING_SOCKET", "LOCAL_EMBEDDING_URL", "LOCAL_EMBEDDING_TOKEN"] as const;

function failingLaunch(): never {
  throw new Error("launch failed", { cause: new Error("root cause") });
}

describe("starting the local server without stopping the agent", () => {
  let tmp = "";
  let saved: NodeJS.ProcessEnv;
  let savedArgv: string[] = [];
  let own: Server | null = null;
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(async () => {
    mocks.linkSync.mockImplementation((await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync);
    saved = { ...process.env };
    savedArgv = [...process.argv];
    tmp = mkdtempSync(join(tmpdir(), "ob-mcp-"));
    process.env.HOME = join(tmp, "user");
    process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
    ensureHome();
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (own) {
      own.closeAllConnections();
      await new Promise((resolve) => own?.close(resolve));
    }
    own = null;
    process.argv.splice(0, process.argv.length, ...savedArgv);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns the saved config when the server cannot be started", async () => {
    const saved = { ...textConfig(), extraction: true };
    writeConfig(saved);

    const result = await startServerOrCarryOn(textConfig(), failingLaunch);

    expect(result).toEqual(saved);
    expect(readConfig()).toEqual(saved);
  });

  it("prints why on stderr when the home cannot hold the socket link, and only the carry-on line otherwise", async () => {
    const printed = () => stderr.mock.calls.map(([text]) => String(text)).join("");
    writeConfig(textConfig());
    await startServerOrCarryOn(textConfig(), failingLaunch);
    expect(stderr).toHaveBeenCalledTimes(1);
    stderr.mockClear();
    mocks.linkSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("links not supported"), { code: "ENOTSUP" });
    });
    await startServerOrCarryOn(textConfig(), failingLaunch);
    expect(stderr).toHaveBeenCalledTimes(2);
    expect(printed()).toContain(homeDir());
  });

  it("refuses a refused home before it reads the config or runs pg0", async () => {
    const { ensureReady } = await vi.importActual<typeof import("./database.js")>("./database.js");
    mocks.ensureReady.mockImplementationOnce(ensureReady);
    const loose = join(tmp, "loose");
    const ran = join(tmp, "pg0-ran");
    mkdirSync(join(loose, "bin"), { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileSync(join(loose, "config.json"), JSON.stringify(textConfig()));
    writeFileSync(join(loose, "bin", "pg0"), `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 1\n`, { mode: SCRIPT_MODE });
    chmodSync(loose, LOOSE_MODE);
    process.env.ONE_BRAIN_HOME = join(tmp, "link-loose");
    symlinkSync(loose, process.env.ONE_BRAIN_HOME);
    await expect(runMcp()).rejects.toThrow(HomeRefusedError);
    expect(existsSync(ran)).toBe(false);
    expect(mocks.startStdioServer).not.toHaveBeenCalled();
  });

  it("logs the stack and the cause of the failure", async () => {
    writeConfig(textConfig());

    await startServerOrCarryOn(textConfig(), failingLaunch);

    const log = readFileSync(join(paths.logs(), "server.log"), "utf8");
    expect(log).toContain("launch failed");
    expect(log).toContain("root cause");
    expect(log).toContain("at ");
  });

  it("gives the agent no embed socket, now or on a config change, when the server cannot be started", async () => {
    const local = localSearchConfig();
    writeConfig(local);
    mocks.ensureReady.mockResolvedValue(local);
    process.argv.splice(1);

    await runMcp();

    for (const key of EMBED_KEYS) expect(process.env[key]).toBeUndefined();
    expect(mocks.watchConfig).toHaveBeenCalledWith(false);
    expect(mocks.watchConfig).not.toHaveBeenCalledWith(true);
  });

  it("gives the agent the embed socket when its own server is running", async () => {
    const local = localSearchConfig();
    writeConfig(local);
    mocks.ensureReady.mockResolvedValue(local);
    own = await listenAsServer(process.pid);

    await runMcp();

    expect(process.env.LOCAL_EMBEDDING_SOCKET).toBe(paths.serverSocket());
    expect(process.env.LOCAL_EMBEDDING_URL).toBeUndefined();
    expect(process.env.LOCAL_EMBEDDING_TOKEN).toBeUndefined();
    expect(mocks.watchConfig).toHaveBeenCalledWith(true);
  });
});
