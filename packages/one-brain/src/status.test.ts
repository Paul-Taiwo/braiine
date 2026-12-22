import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vectorsByFor, writeConfig, type LocalConfig } from "./home.js";
import { statusLines } from "./status.js";
import { leaveStaleSocket, listenAsServer } from "./test-support.js";

const SERVER_LINE = /^The local server is (running|stopped)\.$/;

const config: LocalConfig = {
  version: 1,
  email: null,
  userId: "00000000-0000-4000-8000-000000000001",
  tenantId: "00000000-0000-4000-8000-000000000002",
  search: { mode: "text", vectorsBy: vectorsByFor("text"), generation: 1 },
  extraction: false,
  openaiApiKey: null,
  database: { port: 1, password: "unused" },
  migratedWith: null,
};

async function serverState(): Promise<string | undefined> {
  const line = (await statusLines()).find((candidate) => SERVER_LINE.test(candidate));
  return line === undefined ? undefined : SERVER_LINE.exec(line)?.[1];
}

describe("status", () => {
  let tmp = "";
  let savedHome: string | undefined;
  let server: Server | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ob-st-"));
    savedHome = process.env.ONE_BRAIN_HOME;
    process.env.ONE_BRAIN_HOME = join(tmp, ".one-brain");
    writeConfig(config);
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server?.close(resolve));
    }
    server = null;
    if (savedHome === undefined) delete process.env.ONE_BRAIN_HOME;
    else process.env.ONE_BRAIN_HOME = savedHome;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reports the server stopped when there is no socket file", async () => {
    expect(await serverState()).toBe("stopped");
  });

  it("reports the server stopped when nothing answers on the socket file", async () => {
    leaveStaleSocket();
    expect(await serverState()).toBe("stopped");
  });

  it("reports the server running when it answers on the socket", async () => {
    server = await listenAsServer(process.pid);
    expect(await serverState()).toBe("running");
  });
});
