import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, createHarness, makeHome, readSavedConfig, TEST_TIMEOUT_MS } from "./e2e-support.js";

const QUEUE_WAIT_MS = 2000;
const STAND_IN_SCRIPT = `const http = require("node:http");
process.on("SIGTERM", () => {});
http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(request.url === "/pid" ? { pid: process.pid } : { ok: true, name: "one-brain-mcp" }));
}).listen(Number(process.argv[1]), "127.0.0.1");`;

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("the mcp command", () => {
  const harness = createHarness();
  const { sockets, spawned, track, start, seeded, stopHome, databaseRunning, answersHealth, waitFor, writeSavedConfig, plainConfig, saveSeed } = harness;

  beforeAll(harness.build);
  afterEach(harness.cleanup);
  afterAll(harness.dispose);

  it("goes from an empty home folder to a successful write and search", async () => {
    const home = track(makeHome());
    const agent = start(home);
    await agent.initialize();
    saveSeed(home);
    await agent.write("fact-1");
    expect(await agent.searchUntilFound()).toContain("Railway");
    agent.expectOnlyMcpOnStdout();
  }, TEST_TIMEOUT_MS);

  it("prints nothing but MCP messages on standard output, even on first run", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    await agent.write("fact-1");
    agent.expectOnlyMcpOnStdout();
  }, TEST_TIMEOUT_MS);

  it("lets two agents start at the same moment in an empty home folder", async () => {
    const home = track(makeHome());
    const first = start(home);
    const second = start(home);
    await Promise.all([first.initialize(), second.initialize()]);
    await Promise.all([first.write("fact-a"), second.write("fact-b")]);
    expect(await first.searchUntilFound()).toContain("Railway");
    first.expectOnlyMcpOnStdout();
    second.expectOnlyMcpOnStdout();
  }, TEST_TIMEOUT_MS);

  it("lets a second agent read what the first one wrote", async () => {
    const home = seeded();
    const first = start(home);
    await first.initialize();
    await first.write("fact-1");
    const second = start(home);
    await second.initialize();
    expect(await second.searchUntilFound()).toContain("Railway");
  }, TEST_TIMEOUT_MS);

  it("comes back after the database and the local server were stopped", async () => {
    const home = seeded();
    const first = start(home);
    await first.initialize();
    await first.write("fact-1");
    first.stop();
    const { server } = readSavedConfig(home);
    expect(await answersHealth(server.port)).toBe(true);
    expect(databaseRunning(home)).toBe(true);
    stopHome(home);
    expect(await answersHealth(server.port)).toBe(false);
    expect(databaseRunning(home)).toBe(false);
    const second = start(home);
    await second.initialize();
    await second.write("fact-2");
  }, TEST_TIMEOUT_MS);

  it("ignores a foreign DATABASE_URL and OPENAI_API_KEY in the environment", async () => {
    let openAiRequests = 0;
    const recorder = createHttpServer((_request, response) => {
      openAiRequests += 1;
      response.writeHead(500).end();
    });
    await new Promise<void>((resolveListen) => recorder.listen(0, "127.0.0.1", resolveListen));
    sockets.push(recorder);
    const address = recorder.address();
    const recorderUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/v1`;
    expect((await fetch(`${recorderUrl}/embeddings`, { method: "POST" })).status).toBe(500);
    expect(openAiRequests).toBe(1);
    openAiRequests = 0;
    const home = seeded({
      DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
      OPENAI_API_KEY: "sk-foreign",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_BASE_URL: recorderUrl,
    });
    const agent = start(home);
    await agent.initialize();
    await agent.write("fact-1");
    expect(await agent.searchUntilFound()).toContain("Railway");
    await new Promise((resolveWait) => setTimeout(resolveWait, QUEUE_WAIT_MS));
    expect(openAiRequests).toBe(0);
    expect(await agent.toolNames()).not.toContain("brain_ingest_text");
  }, TEST_TIMEOUT_MS);

  it("moves the database to a free port when the saved one is taken", async () => {
    const home = seeded();
    const first = start(home);
    await first.initialize();
    await first.write("fact-1");
    first.stop();
    stopHome(home);
    const saved = readSavedConfig(home).database.port;
    const blocker = createServer();
    sockets.push(blocker);
    await new Promise<void>((resolveListen) => blocker.listen(saved, "127.0.0.1", resolveListen));
    const second = start(home);
    await second.initialize();
    await second.write("fact-2");
    expect(readSavedConfig(home).database.port).not.toBe(saved);
  }, TEST_TIMEOUT_MS);

  it("lists no skill or artifact tools, and keeps brain_setup_capture", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const names = await agent.toolNames();
    expect(names).toContain("brain_setup_capture");
    expect(names.filter((name) => /skill|artifact/.test(name))).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it("returns a hook address on 127.0.0.1 from brain_setup_capture", async () => {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    const output = JSON.parse(await agent.call("brain_setup_capture", { host: "claude-code" })) as { mcpUrl: string };
    expect(output.mcpUrl.startsWith("http://127.0.0.1:")).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("stops the database and exits 1 when the local server will not stop", async () => {
    const home = seeded();
    const first = start(home);
    await first.initialize();
    first.stop();
    stopHome(home);
    const { server } = readSavedConfig(home);
    const standIn = spawn(process.execPath, ["-e", STAND_IN_SCRIPT, String(server.port)], { stdio: "ignore" });
    spawned.push(standIn);
    writeFileSync(join(home.home, "server.pid"), String(standIn.pid));
    await waitFor(() => answersHealth(server.port));
    const second = start(home);
    await second.initialize();
    expect(databaseRunning(home)).toBe(true);
    second.stop();
    const result = spawnSync(process.execPath, [cli, "stop"], { env: home.env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("The local server did not stop within 5 seconds.");
    expect(databaseRunning(home)).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("stops without the database client installed", async () => {
    const home = track(makeHome());
    writeSavedConfig(home, await plainConfig());
    const result = spawnSync(process.execPath, [cli, "stop"], { env: home.env, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/database client/i);
  }, TEST_TIMEOUT_MS);

  it("serves from a plain shell", async () => {
    const home = seeded();
    const config = await plainConfig();
    writeSavedConfig(home, config);
    const child = spawn(process.execPath, [cli, "serve"], {
      env: { PATH: process.env.PATH, HOME: home.env.HOME, ONE_BRAIN_HOME: home.home },
      stdio: "ignore",
    });
    spawned.push(child);
    await waitFor(() => answersHealth(config.server.port));
  }, TEST_TIMEOUT_MS);
});
