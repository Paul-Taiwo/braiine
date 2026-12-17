import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adapter from "./index.js";

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.EMBEDDING_PROVIDER;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_EMBEDDING_MODEL;
  delete process.env.EMBEDDING_DIM;
});

describe("embedding adapter", () => {
  it("uses deterministic fallback by default", async () => {
    const vector = await adapter.embedText("renewal blockers timeline");
    expect(vector.length).toBe(1536);
    expect(vector.some((value) => value !== 0)).toBe(true);
  });

  it("throws when provider=openai but key missing (no silent deterministic fallback)", async () => {
    process.env.EMBEDDING_PROVIDER = "openai";
    await expect(adapter.embedText("renewal blockers timeline")).rejects.toThrow(/OPENAI_API_KEY/);
  });

  it("calls OpenAI embeddings when provider=openai and key is present", async () => {
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
    process.env.EMBEDDING_DIM = "4";

    const create = vi.fn(async () => ({
      data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }]
    }));

    const vector = await adapter.embedText("hello world", adapter.loadEmbeddingConfig(), () => ({
      embeddings: { create }
    }));

    expect(create).toHaveBeenCalledTimes(1);
    expect(vector.length).toBe(4);
  });

  it("throws when the OpenAI vector dim does not match the configured dim", async () => {
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    process.env.EMBEDDING_DIM = "1536";

    const create = vi.fn(async () => ({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }));
    await expect(
      adapter.embedText("hello world", adapter.loadEmbeddingConfig(), () => ({ embeddings: { create } })),
    ).rejects.toThrow(/dim/);
  });

  it("deterministicEmbedding respects configured dim", () => {
    const vector = adapter.deterministicEmbedding("sample text", 8);
    expect(vector.length).toBe(8);
  });

  it("embeds deterministic batches in input order", async () => {
    const config = { provider: "deterministic" as const, openaiModel: "unused", localModel: "unused", dim: 8 };
    expect(await adapter.embedTexts(["first", "second"], config)).toEqual([
      adapter.deterministicEmbedding("first", 8), adapter.deterministicEmbedding("second", 8)
    ]);
  });

  it("maps batch embeddings by their response indexes", async () => {
    const config = { provider: "openai" as const, openaiApiKey: "test-key",
      openaiModel: "model-a", localModel: "unused", dim: 2 };
    const create = vi.fn(async () => ({ data: [
      { index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }
    ] }));
    expect(await adapter.embedTexts(["first", "second"], config,
      () => ({ embeddings: { create } }))).toEqual([[1, 0], [0, 1]]);
    expect(create).toHaveBeenCalledWith({ model: "model-a",
      input: ["first", "second"], dimensions: 2 });
  });

  it("caches normalized query embeddings by provider, model and dimensions until TTL", async () => {
    let now = 1_000;
    const create = vi.fn(async () => ({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }));
    const client = () => ({ embeddings: { create } });
    const config = { provider: "openai" as const, openaiApiKey: "test-key",
      openaiModel: "model-a", localModel: "unused", dim: 4 };
    await adapter.embedQueryText("  Hello   World ", config, client, () => now);
    await adapter.embedQueryText("hello world", config, client, () => now);
    expect(create).toHaveBeenCalledTimes(1);
    await adapter.embedQueryText("hello world", { ...config, openaiModel: "model-b" }, client, () => now);
    await adapter.embedQueryText("hello world", { ...config, dim: 5 }, client, () => now)
      .catch(() => undefined);
    expect(create).toHaveBeenCalledTimes(3);
    now += 5 * 60_000 + 1;
    await adapter.embedQueryText("hello world", config, client, () => now);
    expect(create).toHaveBeenCalledTimes(4);
  });
});

type FakeCall = { kind: "pipeline" | "run"; task?: string; model?: string; options: unknown; input?: string[]; cacheDir?: unknown };

const fakeCalls = (globalThis as { __fakeCalls?: FakeCall[] }).__fakeCalls ?? [];
(globalThis as { __fakeCalls?: FakeCall[] }).__fakeCalls = fakeCalls;

function makeFakeRuntime(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-embed-"));
  const lib = join(root, "node_modules", "@huggingface", "transformers");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "runtime", type: "module" }));
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "@huggingface/transformers", type: "module", main: "index.js" }));
  writeFileSync(join(lib, "index.js"), `
export const env = {};
export async function pipeline(task, model, options) {
  globalThis.__fakeCalls.push({ kind: "pipeline", task, model, options, cacheDir: env.cacheDir });
  return async (texts, runOptions) => {
    globalThis.__fakeCalls.push({ kind: "run", model, options: runOptions, input: texts });
    return { tolist: () => texts.map(() => Array(384).fill(0.05)) };
  };
}
`);
  return root;
}

function localConfig(overrides: Partial<adapter.EmbeddingConfig> = {}): adapter.EmbeddingConfig {
  return {
    provider: "local",
    openaiModel: "text-embedding-3-small",
    localModel: "Xenova/all-MiniLM-L6-v2",
    dim: 1536,
    ...overrides
  };
}

describe("local embedding provider", () => {
  afterEach(() => {
    fakeCalls.length = 0;
    delete process.env.ONE_BRAIN_EMBED_RUNTIME;
    delete process.env.ONE_BRAIN_EMBED_MODELS;
    delete process.env.LOCAL_EMBEDDING_MODEL;
  });

  it("reads EMBEDDING_PROVIDER=local", () => {
    process.env.EMBEDDING_PROVIDER = "local";
    process.env.ONE_BRAIN_EMBED_RUNTIME = "/runtime";
    process.env.ONE_BRAIN_EMBED_MODELS = "/models";
    const config = adapter.loadEmbeddingConfig();
    expect(config.provider).toBe("local");
    expect(config.localModel).toBe("Xenova/all-MiniLM-L6-v2");
    expect(config.localRuntimeDir).toBe("/runtime");
    expect(config.localModelDir).toBe("/models");
  });

  it("loads the library from the runtime folder and pads 384 numbers to 1536", async () => {
    const localRuntimeDir = makeFakeRuntime();
    const localModelDir = join(localRuntimeDir, "models");
    const vector = await adapter.embedText("hello", localConfig({ localRuntimeDir, localModelDir }));
    expect(vector).toHaveLength(1536);
    expect(vector.slice(0, 384).every((value) => value === 0.05)).toBe(true);
    expect(vector.slice(384).every((value) => value === 0)).toBe(true);
    const pipelineCall = fakeCalls.find((call) => call.kind === "pipeline");
    expect(pipelineCall).toMatchObject({
      task: "feature-extraction",
      model: "Xenova/all-MiniLM-L6-v2",
      options: { dtype: "q8" },
      cacheDir: localModelDir
    });
    expect(fakeCalls.find((call) => call.kind === "run")?.options).toEqual({ pooling: "mean", normalize: true });
  });

  it("embeds a batch in one pipeline call and reuses the pipeline", async () => {
    const localRuntimeDir = makeFakeRuntime();
    const config = localConfig({ localRuntimeDir });
    const vectors = await adapter.embedTexts(["a one", "b two", "c three"], config);
    await adapter.embedTexts(["d four"], config);
    expect(vectors).toHaveLength(3);
    expect(fakeCalls.filter((call) => call.kind === "pipeline")).toHaveLength(1);
    const runs = fakeCalls.filter((call) => call.kind === "run");
    expect(runs).toHaveLength(2);
    expect(runs[0]?.input).toEqual(["a one", "b two", "c three"]);
  });

  it("throws when the model vector is longer than the configured dim", async () => {
    const localRuntimeDir = makeFakeRuntime();
    await expect(adapter.embedText("hello", localConfig({ localRuntimeDir, dim: 128 }))).rejects.toThrow(/dim/);
  });

  it("throws for embedText, embedTexts and embedQueryText when the runtime is missing", async () => {
    const unset = localConfig();
    const missing = localConfig({ localRuntimeDir: join(tmpdir(), "ob-embed-does-not-exist") });
    for (const config of [unset, missing]) {
      await expect(adapter.embedText("hello", config)).rejects.toThrow(/embedding runtime is not installed/);
      await expect(adapter.embedTexts(["hello"], config)).rejects.toThrow(/embedding runtime is not installed/);
      await expect(adapter.embedQueryText("hello", config)).rejects.toThrow(/embedding runtime is not installed/);
    }
  });

  it("never returns the hash vector in local mode", async () => {
    const localRuntimeDir = makeFakeRuntime();
    const vector = await adapter.embedText("hello world", localConfig({ localRuntimeDir }));
    expect(vector).not.toEqual(adapter.deterministicEmbedding("hello world"));
  });

  it("does not reuse a cached query vector across local models", async () => {
    const localRuntimeDir = makeFakeRuntime();
    await adapter.embedQueryText("same query", localConfig({ localRuntimeDir, localModel: "model-a" }));
    await adapter.embedQueryText("same query", localConfig({ localRuntimeDir, localModel: "model-b" }));
    const models = fakeCalls.filter((call) => call.kind === "run").map((call) => call.model);
    expect(models).toEqual(["model-a", "model-b"]);
  });
});
