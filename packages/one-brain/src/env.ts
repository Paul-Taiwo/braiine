import { createHash } from "node:crypto";
import { watchFile } from "node:fs";
import { logLine } from "./error-log.js";
import { paths, readConfig, type LocalConfig, type SearchMode } from "./home.js";
import { DATABASE_NAME, DATABASE_USER } from "./pg0.js";

const CONFIG_LOG = "config.log";
const WATCH_INTERVAL_MS = 2000;
const CONNECTION_LIMIT = 3;
const LOCAL_ROLES = "owner";
const LOCAL_SCOPES = "brain.read,brain.write";

const REMOVED_KEYS = [
  "REDIS_URL",
  "JWT_SECRET",
  "STORAGE_BUCKET",
  "BILLING_ENFORCEMENT",
  "OPENAI_BASE_URL",
  "OPENAI_EMBEDDING_MODEL",
  "OPENAI_INGEST_MODEL",
  "OPENAI_CAPTURE_MODEL",
  "LOCAL_EMBEDDING_MODEL",
  "LOCAL_EMBEDDING_URL",
  "LOCAL_EMBEDDING_TOKEN",
  "EMBEDDING_DIM",
  "ONE_BRAIN_MCP_CLAIMS_JSON",
  "MCP_CLAIMS_JSON",
  "MCP_DEV_MODE",
  "OPENAI_API_KEY",
  "MCP_DEFAULT_SUB",
  "MCP_DEFAULT_TENANT_ID",
  "MCP_DEFAULT_ROLES",
  "MCP_DEFAULT_SCOPES",
] as const;

const EMBEDDING_PROVIDERS: Record<SearchMode, string> = {
  text: "deterministic",
  local: "local",
  openai: "openai",
};

export function databaseUrl(config: LocalConfig): string {
  const { port, password } = config.database;
  return `postgresql://${DATABASE_USER}:${encodeURIComponent(password)}@127.0.0.1:${port}/${DATABASE_NAME}?connection_limit=${CONNECTION_LIMIT}`;
}

export function embedToken(password: string): string {
  return createHash("sha256").update(`embed:${password}`).digest("hex");
}

export function buildEnv(config: LocalConfig, base: NodeJS.ProcessEnv, forAgent = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of REMOVED_KEYS) delete env[key];
  delete env.ONE_BRAIN_EXTRACTION;
  env.DATABASE_URL = databaseUrl(config);
  env.DATABASE_QUIET = "1";
  env.ONE_BRAIN_MCP_SUB = config.userId;
  env.ONE_BRAIN_MCP_TENANT_ID = config.tenantId;
  env.ONE_BRAIN_MCP_ROLES = LOCAL_ROLES;
  env.ONE_BRAIN_MCP_SCOPES = LOCAL_SCOPES;
  env.ONE_BRAIN_MCP_URL = `http://127.0.0.1:${config.server.port}/mcp`;
  env.ONE_BRAIN_PRISMA_RUNTIME = paths.prismaRuntime();
  env.EMBEDDING_PROVIDER = EMBEDDING_PROVIDERS[config.search.mode];
  if (config.search.mode === "local") {
    env.ONE_BRAIN_EMBED_RUNTIME = paths.embedRuntime();
    env.ONE_BRAIN_EMBED_MODELS = paths.models();
    if (forAgent) {
      env.LOCAL_EMBEDDING_URL = `http://127.0.0.1:${config.server.port}/embed`;
      env.LOCAL_EMBEDDING_TOKEN = embedToken(config.database.password);
    }
  }
  if ((config.search.mode === "openai" || config.extraction) && config.openaiApiKey) {
    env.OPENAI_API_KEY = config.openaiApiKey;
  }
  if (!config.extraction) env.ONE_BRAIN_EXTRACTION = "off";
  return env;
}

export function applyEnv(config: LocalConfig, forAgent = false): void {
  const next = buildEnv(config, process.env, forAgent);
  for (const key of Object.keys(process.env)) {
    if (!(key in next)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined) process.env[key] = value;
  }
}

export function reloadConfig(forAgent = false): void {
  try {
    const config = readConfig();
    if (config) applyEnv(config, forAgent);
  } catch (error) {
    logLine(CONFIG_LOG, `could not reload config.json: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

export function watchConfig(forAgent = false): void {
  watchFile(paths.config(), { interval: WATCH_INTERVAL_MS }, () => reloadConfig(forAgent)).unref();
}
