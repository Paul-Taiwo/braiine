import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEnv, buildEnv, reloadConfig } from "./env.js";
import { paths, vectorsByFor, type LocalConfig, type SearchMode } from "./home.js";

function config(overrides: Partial<LocalConfig> = {}, mode: SearchMode = "text"): LocalConfig {
  return {
    version: 1,
    email: null,
    userId: "user-1",
    tenantId: "tenant-1",
    search: { mode, vectorsBy: vectorsByFor(mode), generation: 1 },
    extraction: false,
    openaiApiKey: "sk-local",
    database: { port: 54329, password: "secret" },
    server: { port: 8787 },
    migratedWith: null,
    ...overrides,
  };
}

const FOREIGN = {
  DATABASE_URL: "postgresql://other:other@db.example.com:5432/other",
  OPENAI_API_KEY: "sk-foreign",
  OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
  REDIS_URL: "redis://redis.example.com:6379",
  JWT_SECRET: "foreign-secret",
  STORAGE_BUCKET: "foreign-bucket",
  EMBEDDING_PROVIDER: "openai",
  ONE_BRAIN_MCP_SCOPES: "brain.admin",
  MCP_DEFAULT_SCOPES: "brain.admin",
  MCP_DEFAULT_SUB: "someone-else",
  MCP_DEFAULT_TENANT_ID: "other-tenant",
  MCP_DEFAULT_ROLES: "admin",
};

describe("buildEnv", () => {
  it("ignores a DATABASE_URL, OPENAI_API_KEY, OPENAI_BASE_URL, REDIS_URL, JWT_SECRET, STORAGE_BUCKET and EMBEDDING_PROVIDER from the person's shell", () => {
    const env = buildEnv(config(), { ...FOREIGN, PATH: "/usr/bin" });
    expect(env.DATABASE_URL).toBe("postgresql://onebrain:secret@127.0.0.1:54329/onebrain?connection_limit=3");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.REDIS_URL).toBeUndefined();
    expect(env.JWT_SECRET).toBeUndefined();
    expect(env.STORAGE_BUCKET).toBeUndefined();
    expect(env.EMBEDDING_PROVIDER).toBe("deterministic");
    expect(env.PATH).toBe("/usr/bin");
  });

  it("gives the local identity read and write scopes whatever the shell says", () => {
    const env = buildEnv(config(), { ...FOREIGN });
    expect(env.ONE_BRAIN_MCP_SCOPES).toBe("brain.read,brain.write");
    expect(env.MCP_DEFAULT_SCOPES).toBeUndefined();
    expect(env.MCP_DEFAULT_SUB).toBeUndefined();
    expect(env.MCP_DEFAULT_TENANT_ID).toBeUndefined();
    expect(env.MCP_DEFAULT_ROLES).toBeUndefined();
  });

  it("encodes the password in the database URL", () => {
    const url = new URL(buildEnv(config({ database: { port: 54329, password: "p@ss/word" } }), {}).DATABASE_URL ?? "");
    expect(decodeURIComponent(url.password)).toBe("p@ss/word");
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).toBe("54329");
  });

  it("passes the OpenAI key only when the person chose OpenAI embeddings or extraction", () => {
    const base = { OPENAI_API_KEY: "sk-foreign" };
    expect(buildEnv(config({}, "text"), base).OPENAI_API_KEY).toBeUndefined();
    expect(buildEnv(config({}, "local"), base).OPENAI_API_KEY).toBeUndefined();
    expect(buildEnv(config({}, "openai"), base).OPENAI_API_KEY).toBe("sk-local");
    expect(buildEnv(config({ extraction: true }, "text"), base).OPENAI_API_KEY).toBe("sk-local");
    expect(buildEnv(config({ extraction: true }, "openai"), base).OPENAI_API_KEY).toBe("sk-local");
  });

  it("turns extraction off unless the person said yes", () => {
    expect(buildEnv(config({ extraction: false }), {}).ONE_BRAIN_EXTRACTION).toBe("off");
    expect(buildEnv(config({ extraction: true }), { ONE_BRAIN_EXTRACTION: "off" }).ONE_BRAIN_EXTRACTION).not.toBe("off");
  });

  it("sets the exact embedding provider for each search mode", () => {
    expect(buildEnv(config({}, "text"), {}).EMBEDDING_PROVIDER).toBe("deterministic");
    expect(buildEnv(config({}, "local"), {}).EMBEDDING_PROVIDER).toBe("local");
    expect(buildEnv(config({}, "openai"), {}).EMBEDDING_PROVIDER).toBe("openai");
  });

  it("sets the local identity and the embedding paths only in local mode", () => {
    const local = buildEnv(config({}, "local"), {});
    expect(local.ONE_BRAIN_MCP_SUB).toBe("user-1");
    expect(local.ONE_BRAIN_MCP_TENANT_ID).toBe("tenant-1");
    expect(local.ONE_BRAIN_MCP_ROLES).toBe("owner");
    expect(local.ONE_BRAIN_MCP_URL).toBe("http://127.0.0.1:8787/mcp");
    expect(local.ONE_BRAIN_EMBED_RUNTIME).toBeTruthy();
    expect(local.ONE_BRAIN_EMBED_MODELS).toBeTruthy();
    expect(buildEnv(config({}, "text"), {}).ONE_BRAIN_EMBED_RUNTIME).toBeUndefined();
  });

  it("drops the shell's built-in model and extraction model choices", () => {
    const env = buildEnv(config({ extraction: true }, "local"), { LOCAL_EMBEDDING_MODEL: "someone/else", OPENAI_INGEST_MODEL: "other-model" });
    expect(env.LOCAL_EMBEDDING_MODEL).toBeUndefined();
    expect(env.OPENAI_INGEST_MODEL).toBeUndefined();
  });

  it("does not change the object it was given", () => {
    const base = { ...FOREIGN };
    buildEnv(config(), base);
    expect(base).toEqual(FOREIGN);
  });
});

describe("applyEnv", () => {
  const saved = { ...process.env };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it("applyEnv removes a key the person had set", () => {
    process.env.REDIS_URL = "redis://redis.example.com:6379";
    applyEnv(config());
    expect(process.env.REDIS_URL).toBeUndefined();
    expect(process.env.DATABASE_URL).toContain("127.0.0.1:54329");
  });

  it("keeps keys that are not local-mode keys", () => {
    process.env.ONE_BRAIN_TEST_UNRELATED = "keep";
    applyEnv(config());
    expect(process.env.ONE_BRAIN_TEST_UNRELATED).toBe("keep");
    expect(process.env.PATH).toBe(saved.PATH);
  });
});

describe("reloadConfig", () => {
  const saved = { ...process.env };
  let home = "";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "one-brain-env-"));
    process.env.ONE_BRAIN_HOME = home;
    mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
  });

  it("a config that cannot be applied leaves the environment untouched", () => {
    writeFileSync(paths.config(), JSON.stringify({ version: 1 }));
    process.env.REDIS_URL = "redis://redis.example.com:6379";
    const before = { ...process.env };
    expect(() => reloadConfig()).not.toThrow();
    expect(process.env).toEqual(before);
  });

  it("a damaged config is logged as one line without the password", () => {
    writeFileSync(paths.config(), '{"database":{"password":"hunter2secret"},');
    reloadConfig();
    const lines = readFileSync(join(paths.logs(), "config.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("hunter2secret");
  });

  it("an unwritable log folder does not make reloadConfig throw or change the settings", () => {
    writeFileSync(paths.config(), '{"database":{"password":"hunter2secret"},');
    writeFileSync(paths.logs(), "not a folder");
    const before = { ...process.env };
    const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => reloadConfig()).not.toThrow();
    expect(process.env).toEqual(before);
    expect(written).toHaveBeenCalledTimes(1);
  });

  it("a missing config leaves the environment untouched", () => {
    const before = { ...process.env };
    expect(() => reloadConfig()).not.toThrow();
    expect(process.env).toEqual(before);
  });
});
