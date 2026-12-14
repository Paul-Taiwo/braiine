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
});
