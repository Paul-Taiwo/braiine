import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { deterministicEmbedding } from "@one-brain/embeddings";
import { Agent, createHarness, makeHome, queryDatabase, readSavedConfig, runSetupCommand, runSetupWithoutTerminal, SetupSession, TEST_TIMEOUT_MS, type Home, type SetupStep } from "./e2e-support.js";

const MEANING_QUERY = "where does our backend get hosted";
const BACKUP_TEXT = "Database backups run nightly at 02:00 UTC";
const SEARCH_ATTEMPTS = 120;
const SEARCH_WAIT_MS = 500;
const BUILT_IN_DIMENSION = 384;
const BUILT_IN_VECTORS = "local:Xenova/all-MiniLM-L6-v2";
const TEXT_VECTORS = "deterministic";
const MODEL_FILE_EXTENSION = ".onnx";

const DISTRACTORS = [
  "Our office dog is called Biscuit and likes long walks",
  "The quarterly board meeting is held in the Lisbon office",
];
const KEEP_ALL: SetupStep[] = [
  { prompt: "Email (optional", reply: "" },
  { prompt: "Search: 1)", reply: "" },
  { prompt: "Let OpenAI turn", reply: "" },
];

const TO_BUILT_IN: SetupStep[] = [
  { prompt: "Email (optional", reply: "" },
  { prompt: "Search: 1)", reply: "2" },
  { prompt: "Let OpenAI turn", reply: "n" },
];

type Hit = { text: string; score: number };

async function hits(agent: Agent, query: string): Promise<Hit[]> {
  return (JSON.parse(await agent.call("brain_search", { query })) as { hits: Hit[] }).hits;
}

async function foundByMeaning(agent: Agent): Promise<boolean> {
  return (await hits(agent, MEANING_QUERY)).some((hit) => hit.text.includes("Railway") && hit.score > 0);
}

async function topHitUntil(agent: Agent, query: string, needle: string): Promise<string> {
  let top = "";
  for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt += 1) {
    const [hit] = await hits(agent, query);
    top = hit?.text ?? "";
    if (hit && hit.score > 0 && top.includes(needle)) return top;
    await new Promise((resolveWait) => setTimeout(resolveWait, SEARCH_WAIT_MS));
  }
  return top;
}

function vectorFor(home: Home, like: string): { chunk: string; embedding: number[] } | null {
  const [row] = queryDatabase<{ chunk: string; embedding: string }>(
    home,
    `SELECT chunk_text AS chunk, embedding::text AS embedding FROM vector_records WHERE chunk_text LIKE '%${like}%'`,
  );
  return row ? { chunk: row.chunk, embedding: JSON.parse(row.embedding) as number[] } : null;
}

async function vectorUntil(home: Home, like: string, accept: (embedding: number[]) => boolean): Promise<{ chunk: string; embedding: number[] }> {
  for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt += 1) {
    const found = vectorFor(home, like);
    if (found && accept(found.embedding)) return found;
    await new Promise((resolveWait) => setTimeout(resolveWait, SEARCH_WAIT_MS));
  }
  throw new Error(`No accepted vector for ${like}.`);
}

function vectorJobCount(home: Home): number {
  return Number(queryDatabase<{ count: string }>(home, "SELECT count(*)::text AS count FROM continuity_outbox WHERE queue_name = 'vector-index'")[0]?.count);
}

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("the setup command", () => {
  const harness = createHarness();
  const { track, start, seeded, saveSeed, saveEmbedSeed } = harness;

  beforeAll(harness.build);
  afterEach(harness.cleanup);
  afterAll(harness.dispose);

  async function writeRecords(agent: Agent): Promise<void> {
    await agent.write("fact-1");
    for (const [index, text] of DISTRACTORS.entries()) await agent.write(`distractor-${index}`, text);
    expect(await agent.searchUntilFound()).toContain("Railway");
  }

  async function homeWithFact(): Promise<{ home: Home; agent: Agent }> {
    const home = seeded();
    const agent = start(home);
    await agent.initialize();
    await writeRecords(agent);
    return { home, agent };
  }

  function interruptReembed(home: Home): void {
    const saved = readSavedConfig(home);
    writeFileSync(join(home.home, "config.json"), JSON.stringify({ ...saved, search: { ...saved.search, vectorsBy: TEXT_VECTORS, generation: saved.search.generation + 1 } }));
  }

  async function setupSucceeds(home: Home): Promise<void> {
    const result = await runSetupCommand(home, TO_BUILT_IN);
    expect(result.status, result.output).toBe(0);
  }

  async function stopped(agent: Agent): Promise<void> {
    agent.stop();
    await agent.exit();
  }

  it("re-embeds every record when the mode changes from text to built-in, and search then finds a record by meaning", async () => {
    const home = track(makeHome());
    const first = start(home);
    await first.initialize();
    saveSeed(home);
    await writeRecords(first);
    expect(await foundByMeaning(first)).toBe(false);
    await stopped(first);
    await setupSucceeds(home);
    saveEmbedSeed(home);
    expect(readSavedConfig(home).search).toMatchObject({ mode: "local", vectorsBy: BUILT_IN_VECTORS, generation: 2 });
    const second = start(home);
    await second.initialize();
    expect(await topHitUntil(second, MEANING_QUERY, "Railway")).toContain("Railway");
  }, TEST_TIMEOUT_MS);

  it("never stores a hash vector in built-in mode", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    await setupSucceeds(home);
    const next = start(home);
    await next.initialize();
    await next.write("fact-2", BACKUP_TEXT);
    const stored = await vectorUntil(home, "nightly", () => true);
    expect(stored.embedding).toHaveLength(deterministicEmbedding(stored.chunk).length);
    expect(stored.embedding).not.toEqual(deterministicEmbedding(stored.chunk));
    expect(stored.embedding.slice(BUILT_IN_DIMENSION).every((value) => value === 0)).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("picks up the new mode in an agent that was already running", async () => {
    const { home, agent } = await homeWithFact();
    expect(await foundByMeaning(agent)).toBe(false);
    await setupSucceeds(home);
    expect(await topHitUntil(agent, MEANING_QUERY, "Railway")).toContain("Railway");
  }, TEST_TIMEOUT_MS);

  it("changes nothing when setup runs twice with the same answers", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    await setupSucceeds(home);
    const configFile = join(home.home, "config.json");
    const before = readFileSync(configFile, "utf8");
    const jobsBefore = vectorJobCount(home);
    await setupSucceeds(home);
    expect(readFileSync(configFile, "utf8")).toBe(before);
    expect(readSavedConfig(home).search.generation).toBe(2);
    expect(vectorJobCount(home)).toBe(jobsBefore);
  }, TEST_TIMEOUT_MS);

  it("finishes an interrupted re-embed on the next start", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    await setupSucceeds(home);
    interruptReembed(home);
    queryDatabase(home, `UPDATE vector_records SET embedding = array_fill(0, ARRAY[1536])::vector WHERE chunk_text LIKE '%Railway%' RETURNING 1`);
    const next = start(home);
    await next.initialize();
    await vectorUntil(home, "Railway", (embedding) => embedding.some((value) => value !== 0));
    for (let attempt = 0; attempt < SEARCH_ATTEMPTS && readSavedConfig(home).search.vectorsBy !== BUILT_IN_VECTORS; attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, SEARCH_WAIT_MS));
    }
    expect(readSavedConfig(home).search.vectorsBy).toBe(BUILT_IN_VECTORS);
  }, TEST_TIMEOUT_MS);

  it("leaves the config untouched when the built-in model runtime cannot be installed", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    rmSync(join(home.home, "runtime", "embed"), { recursive: true, force: true });
    writeFileSync(join(home.home, "runtime", "embed"), "");
    const configFile = join(home.home, "config.json");
    const before = readFileSync(configFile, "utf8");
    const result = await runSetupCommand(home, TO_BUILT_IN);
    expect(result.status).not.toBe(0);
    expect(readFileSync(configFile, "utf8")).toBe(before);
  }, TEST_TIMEOUT_MS);

  it("puts dead vector jobs back to pending even when the answers do not change", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    queryDatabase(home, "UPDATE continuity_outbox SET status = 'dead', attempts = 5 WHERE queue_name = 'vector-index' RETURNING 1");
    harness.stopHome(home);
    const result = await runSetupCommand(home, KEEP_ALL);
    expect(result.status, result.output).toBe(0);
    const rows = queryDatabase<{ status: string; attempts: number }>(home, "SELECT status, attempts FROM continuity_outbox WHERE queue_name = 'vector-index'");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.status === "pending" && row.attempts === 0)).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("keeps every saved value when setup runs with no terminal", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    harness.stopHome(home);
    const saved = readSavedConfig(home);
    const configFile = join(home.home, "config.json");
    writeFileSync(configFile, JSON.stringify({ ...saved, email: "me@example.com", search: { mode: "local", vectorsBy: BUILT_IN_VECTORS, generation: 5 }, extraction: true, openaiApiKey: "sk-kept" }, null, 2));
    const before = readFileSync(configFile, "utf8");
    const result = runSetupWithoutTerminal(home);
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(configFile, "utf8")).toBe(before);
    expect(result.output).not.toContain("Current");
  }, TEST_TIMEOUT_MS);

  it("queues the interrupted generation once when two agents start together", async () => {
    const { home, agent } = await homeWithFact();
    await stopped(agent);
    await setupSucceeds(home);
    interruptReembed(home);
    const generation = readSavedConfig(home).search.generation;
    const first = start(home);
    const second = start(home);
    await Promise.all([first.initialize(), second.initialize()]);
    const [counts] = queryDatabase<{ queued: string; records: string }>(
      home,
      `SELECT (SELECT count(*) FROM continuity_outbox WHERE queue_name = 'vector-index' AND job_key LIKE '%:g${generation}')::text AS queued,
        ((SELECT count(*) FROM facts WHERE archived_at IS NULL) + (SELECT count(*) FROM decisions WHERE status <> 'archived') + (SELECT count(*) FROM tasks WHERE status <> 'archived'))::text AS records`,
    );
    expect(Number(counts?.records)).toBeGreaterThan(0);
    expect(counts?.queued).toBe(counts?.records);
  }, TEST_TIMEOUT_MS);

  it("does not make an agent wait while setup is still asking its questions, and downloads the built-in model", async () => {
    const home = seeded();
    rmSync(join(home.home, "models"), { recursive: true, force: true });
    const session = new SetupSession(home);
    try {
      let from = await session.seen("Email (optional");
      const agent = start(home);
      await agent.initialize();
      expect(session.finished).toBe(false);
      session.reply("");
      from = await session.seen("Search: 1)", from);
      session.reply("2");
      await session.seen("Let OpenAI turn", from);
      session.reply("n");
      session.closeInput();
      const result = await session.done;
      expect(result.status, result.output).toBe(0);
    } finally {
      session.kill();
    }
    expect(readSavedConfig(home).search).toMatchObject({ mode: "local", vectorsBy: BUILT_IN_VECTORS });
    const modelFiles = readdirSync(join(home.home, "models"), { recursive: true, encoding: "utf8" });
    expect(modelFiles.some((file) => file.endsWith(MODEL_FILE_EXTENSION))).toBe(true);
  }, TEST_TIMEOUT_MS);
});
