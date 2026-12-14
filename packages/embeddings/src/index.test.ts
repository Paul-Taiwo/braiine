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
    const config = { provider: "deterministic" as const, openaiModel: "unused", dim: 8 };
    expect(await adapter.embedTexts(["first", "second"], config)).toEqual([
      adapter.deterministicEmbedding("first", 8), adapter.deterministicEmbedding("second", 8)
    ]);
  });

  it("maps batch embeddings by their response indexes", async () => {
    const config = { provider: "openai" as const, openaiApiKey: "test-key",
      openaiModel: "model-a", dim: 2 };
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
      openaiModel: "model-a", dim: 4 };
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
