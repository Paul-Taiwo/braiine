import { createInterface } from "node:readline/promises";
import { ensureIdentity, ensureReady } from "./database.js";
import { applyEnv } from "./env.js";
import { logError, logLine } from "./error-log.js";
import { readConfig, SEARCH_MODE_LABELS, vectorsByFor, withLock, writeConfig, type LocalConfig, type SearchMode } from "./home.js";
import { ensureServer, stopServer } from "./local-server.js";
import { ensureEmbedRuntime } from "./runtime.js";
import { drainUntilSettled, waitForVectorJobsToSettle } from "./vector-jobs.js";

export type SetupAnswers = { email: string | null; mode: SearchMode; openaiApiKey: string | null; extraction: boolean };

type SetupIo = { ask(question: string): Promise<string>; say(line: string): void };

const EMAIL_QUESTION = "Email (optional, Enter to skip):";
const MODE_QUESTION = `Search: 1) ${SEARCH_MODE_LABELS.text}  2) ${SEARCH_MODE_LABELS.local}  3) ${SEARCH_MODE_LABELS.openai}`;
const MODE_NOTE = "Text finds records by their words only.";
const KEY_QUESTION = "OpenAI API key:";
const EXTRACTION_QUESTION =
  "Let OpenAI turn captured sessions into decisions, facts and tasks? Your prompts, tool inputs and tool results are sent to OpenAI. (y/N)";
const MODE_CHOICES = new Map<string, SearchMode>([
  ["1", "text"],
  ["2", "local"],
  ["3", "openai"],
]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const YES = /^y(es)?$/i;
const NO = /^no?$/i;
const EMAIL_ATTEMPTS = 2;
const SETUP_LOG = "setup.log";
const MODEL_WARM_UP_TEXT = "one-brain";
const MODEL_DOWNLOAD_FAILED_MESSAGE = "The model could not be downloaded. Search will try again when it is first used.";
const MS_PER_HOUR = 60 * 60 * 1000;
const STARTUP_WAIT_LIMIT_MS = 2 * MS_PER_HOUR;
const NO_KEY_MESSAGE = "No key was given, so search stays on text.";
const EXTRACTION_OFF_MESSAGE = "Extraction stays off because there is no OpenAI key.";
const BAD_EMAIL_MESSAGE = "That does not look like an email.";
const EMAIL_SKIPPED_MESSAGE = "Email skipped.";
const REEMBED_MESSAGE = "Re-embedding your records. This can take a while.";
const STARTUP_DEAD_MESSAGE = "Re-embed stopped: some records could not be embedded. Run: one-brain setup";
const STARTUP_TIMEOUT_MESSAGE = `Re-embed did not finish within ${STARTUP_WAIT_LIMIT_MS / MS_PER_HOUR} hours. Run: one-brain setup`;
const STARTUP_FAILED_MESSAGE = "Re-embed watch failed. Run: one-brain setup";
const UNCHANGED_MESSAGE = "Nothing changed.";
const CONNECT_CLAUDE_MESSAGE = "Connect Claude Code:";
const CONNECT_OTHERS_MESSAGE = "Connect other agents with this config:";

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

const SILENT_IO: SetupIo = { ask: async () => "", say: () => undefined };

function terminalIo(): SetupIo & { close(): void } {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  return { ask: (question) => terminal.question(`${question} `), say, close: () => terminal.close() };
}

async function askEmail(current: string | null, io: SetupIo): Promise<string | null> {
  if (current) io.say(`Current email: ${current}`);
  for (let attempt = 0; attempt < EMAIL_ATTEMPTS; attempt += 1) {
    const reply = (await io.ask(EMAIL_QUESTION)).trim();
    if (reply === "") return current;
    if (EMAIL_PATTERN.test(reply)) return reply;
    if (attempt < EMAIL_ATTEMPTS - 1) io.say(BAD_EMAIL_MESSAGE);
  }
  io.say(EMAIL_SKIPPED_MESSAGE);
  return current;
}

export async function askSetup(current: LocalConfig | null, io: SetupIo): Promise<SetupAnswers> {
  const email = await askEmail(current?.email ?? null, io);
  const currentMode = current?.search.mode ?? "text";
  const choice = (await io.ask(`${MODE_QUESTION}\n${MODE_NOTE}`)).trim();
  let mode = MODE_CHOICES.get(choice) ?? currentMode;
  let key = current?.openaiApiKey ?? null;
  let keyAsked = false;
  const requestKey = async (): Promise<void> => {
    keyAsked = true;
    const reply = (await io.ask(KEY_QUESTION)).trim();
    if (reply !== "") key = reply;
  };
  if (mode === "openai") {
    await requestKey();
    if (!key) {
      io.say(NO_KEY_MESSAGE);
      mode = "text";
    }
  }
  const reply = (await io.ask(EXTRACTION_QUESTION)).trim();
  let extraction = YES.test(reply) || (!NO.test(reply) && (current?.extraction ?? false));
  if (extraction && !key && !keyAsked) await requestKey();
  if (extraction && !key) {
    io.say(EXTRACTION_OFF_MESSAGE);
    extraction = false;
  }
  return { email, mode, openaiApiKey: mode === "openai" || extraction ? key : null, extraction };
}

function reembedPending(config: LocalConfig): boolean {
  return config.search.vectorsBy !== vectorsByFor(config.search.mode);
}

export function applyAnswers(config: LocalConfig, answers: SetupAnswers): { config: LocalConfig; reembed: boolean } {
  const reembed = vectorsByFor(answers.mode) !== config.search.vectorsBy || reembedPending(config);
  return {
    config: {
      ...config,
      email: answers.email,
      search: { ...config.search, mode: answers.mode, generation: reembed ? config.search.generation + 1 : config.search.generation },
      extraction: answers.extraction,
      openaiApiKey: answers.openaiApiKey,
    },
    reembed,
  };
}

export function connectLines(): string[] {
  return [
    CONNECT_CLAUDE_MESSAGE,
    "claude mcp add one-brain -- npx -y one-brain mcp",
    CONNECT_OTHERS_MESSAGE,
    "{",
    '  "mcpServers": {',
    '    "one-brain": {',
    '      "command": "npx",',
    '      "args": ["-y", "one-brain", "mcp"]',
    "    }",
    "  }",
    "}",
  ];
}

export async function collectAnswers(current: LocalConfig | null, interactive: boolean): Promise<SetupAnswers> {
  if (!interactive) return askSetup(current, SILENT_IO);
  const terminal = terminalIo();
  try {
    return await askSetup(current, terminal);
  } finally {
    terminal.close();
  }
}

function applyToConfig(fresh: LocalConfig, answers: SetupAnswers): { config: LocalConfig; changed: boolean; reembed: boolean } {
  const { config, reembed } = applyAnswers(fresh, answers);
  return { config, changed: JSON.stringify(config) !== JSON.stringify(fresh), reembed };
}

async function downloadModel(config: LocalConfig): Promise<void> {
  const { embedText } = await import("@one-brain/embeddings");
  applyEnv(config);
  try {
    await embedText(MODEL_WARM_UP_TEXT);
  } catch (error) {
    say(MODEL_DOWNLOAD_FAILED_MESSAGE);
    logError(SETUP_LOG, error);
  }
}

async function installBuiltInModel(config: LocalConfig): Promise<void> {
  await ensureEmbedRuntime();
  await downloadModel(config);
}

export async function adoptAnswers(base: LocalConfig, answers: SetupAnswers, isNew: boolean): Promise<LocalConfig> {
  const { config } = applyToConfig(base, answers);
  if (config.search.mode === "local") await installBuiltInModel(config);
  if (!isNew) return config;
  return { ...config, search: { ...config.search, vectorsBy: vectorsByFor(config.search.mode) } };
}

async function saveVectorsBy(config: LocalConfig): Promise<void> {
  await withLock(async () => {
    const saved = readConfig();
    if (!saved || saved.search.generation !== config.search.generation) return;
    writeConfig({ ...saved, search: { ...saved.search, vectorsBy: vectorsByFor(config.search.mode) } });
  });
}

export async function queueInterruptedReembed(config: LocalConfig): Promise<void> {
  const { queueReembedAll } = await import("@one-brain/continuity-writes");
  if (config.search.mode === "local") await ensureEmbedRuntime();
  await queueReembedAll({ tenantId: config.tenantId, generation: config.search.generation });
}

export function watchReembed(config: LocalConfig): void {
  waitForVectorJobsToSettle(config.tenantId, STARTUP_WAIT_LIMIT_MS)
    .then(async (settled) => {
      if (settled === "done") await saveVectorsBy(config);
      else logLine(SETUP_LOG, settled === "dead" ? STARTUP_DEAD_MESSAGE : STARTUP_TIMEOUT_MESSAGE);
    })
    .catch(() => logLine(SETUP_LOG, STARTUP_FAILED_MESSAGE));
}

async function reembed(config: LocalConfig): Promise<void> {
  const { queueReembedAll } = await import("@one-brain/continuity-writes");
  applyEnv(config);
  await queueReembedAll({ tenantId: config.tenantId, generation: config.search.generation });
  await drainUntilSettled(config.tenantId);
  await saveVectorsBy(config);
}

export async function runSetup(options: { interactive: boolean }): Promise<void> {
  const existed = readConfig() !== null;
  let rebuild = false;
  const ready = await ensureReady(options);
  const { requeueDeadVectorJobs } = await import("@one-brain/continuity-writes");
  await requeueDeadVectorJobs(ready.tenantId);
  if (existed) {
    const answers = await collectAnswers(ready, options.interactive);
    if (answers.mode === "local") await withLock(() => installBuiltInModel(applyAnswers(ready, answers).config));
    const saved = await withLock(async () => {
      const applied = applyToConfig(readConfig() ?? ready, answers);
      if (applied.changed) writeConfig(applied.config);
      return applied;
    });
    rebuild = saved.reembed;
    if (!saved.changed) say(UNCHANGED_MESSAGE);
    else {
      applyEnv(saved.config);
      await ensureIdentity(saved.config);
    }
  }
  const latest = readConfig() ?? ready;
  if (rebuild || reembedPending(latest)) {
    say(REEMBED_MESSAGE);
    await stopServer();
    await ensureServer(latest);
    await reembed(latest);
  }
  for (const line of connectLines()) say(line);
}
