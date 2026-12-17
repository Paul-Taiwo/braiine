import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths, readConfig, writeConfig, type LocalConfig } from "./home.js";
import { startServerOrCarryOn } from "./mcp.js";
import { findFreePort } from "./pg0.js";

function configWith(serverPort: number): LocalConfig {
  return {
    version: 1,
    email: null,
    userId: "00000000-0000-4000-8000-000000000001",
    tenantId: "00000000-0000-4000-8000-000000000002",
    search: { mode: "text", vectorsBy: "deterministic", generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: "unused" },
    server: { port: serverPort },
    migratedWith: null,
  };
}

describe("starting the local server without stopping the agent", () => {
  let tmp = "";
  let previousHome: string | undefined;
  let previousUserHome: string | undefined;
  let blocker: Server | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "one-brain-mcp-unit-"));
    previousHome = process.env.ONE_BRAIN_HOME;
    previousUserHome = process.env.HOME;
    process.env.HOME = join(tmp, "user");
    process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (blocker) await new Promise((resolve) => blocker?.close(resolve));
    blocker = null;
    if (previousUserHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousUserHome;
    if (previousHome === undefined) delete process.env.ONE_BRAIN_HOME;
    else process.env.ONE_BRAIN_HOME = previousHome;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns the saved config, with the moved port, when the server fails after the port moved", async () => {
    const taken = await findFreePort();
    const stale = configWith(taken);
    writeConfig(stale);
    blocker = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => blocker?.listen(taken, "127.0.0.1", resolve));
    const launch = () => {
      throw new Error("launch failed", { cause: new Error("root cause") });
    };

    const result = await startServerOrCarryOn(stale, launch);

    const saved = readConfig();
    expect(saved?.server.port).not.toBe(taken);
    expect(result).toEqual(saved);
  });

  it("logs the stack and the cause of the failure", async () => {
    const stale = configWith(await findFreePort());
    writeConfig(stale);
    blocker = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => blocker?.listen(stale.server.port, "127.0.0.1", resolve));
    const launch = () => {
      throw new Error("launch failed", { cause: new Error("root cause") });
    };

    await startServerOrCarryOn(stale, launch);

    const log = readFileSync(join(paths.logs(), "server.log"), "utf8");
    expect(log).toContain("launch failed");
    expect(log).toContain("root cause");
    expect(log).toContain("at ");
  });
});
