import OpenAI from "openai";

export const DEFAULT_EMBEDDING_DIM = 1536;

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1);
}

export function deterministicEmbedding(text: string, dim = DEFAULT_EMBEDDING_DIM): number[] {
  const vector = new Array<number>(dim).fill(0);
  const tokens = tokenize(text);

  if (tokens.length === 0) {
    return vector;
  }

  for (const token of tokens) {
    let hash = 2166136261;
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }

    const bucket = Math.abs(hash) % dim;
    vector[bucket] += 1;
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    return vector;
  }

  return vector.map((value) => Number((value / norm).toFixed(6)));
}

export type EmbeddingProvider = "deterministic" | "openai";

export type EmbeddingConfig = {
  provider: EmbeddingProvider;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel: string;
  dim: number;
};

export function loadEmbeddingConfig(): EmbeddingConfig {
  const providerRaw = (process.env.EMBEDDING_PROVIDER ?? "deterministic").toLowerCase();
  const provider: EmbeddingProvider = providerRaw === "openai" ? "openai" : "deterministic";

  return {
    provider,
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL,
    openaiModel: process.env.OPENAI_EMBEDDING_MODEL ?? "text-embedding-3-small",
    dim: Number(process.env.EMBEDDING_DIM ?? String(DEFAULT_EMBEDDING_DIM))
  };
}

export function createOpenAIClient(apiKey: string, baseURL?: string): OpenAI {
  return new OpenAI({ apiKey, baseURL });
}

export async function embedText(
  text: string,
  config: EmbeddingConfig = loadEmbeddingConfig(),
  createClient: (apiKey: string, baseURL?: string) => { embeddings: { create: (input: { model: string; input: string; dimensions?: number }) => Promise<{ data: Array<{ embedding: number[] }> }> } } = createOpenAIClient
): Promise<number[]> {
  if (config.provider !== "openai") {
    return deterministicEmbedding(text, config.dim);
  }

  // Do NOT fall back to deterministic embeddings for an OpenAI-configured store:
  // hash-based vectors live in a different space, so mixing them silently and
  // permanently corrupts similarity ranking. Fail loudly so the write is retried.
  if (!config.openaiApiKey) {
    throw new Error("EMBEDDING_PROVIDER=openai but OPENAI_API_KEY is unset");
  }

  const client = createClient(config.openaiApiKey, config.openaiBaseUrl);
  const response = await client.embeddings.create({
    model: config.openaiModel,
    input: text,
    dimensions: config.dim
  });

  const vector = response.data[0]?.embedding;
  if (!vector || vector.length === 0) {
    throw new Error(`OpenAI returned an empty vector for model=${config.openaiModel}`);
  }
  if (vector.length !== config.dim) {
    throw new Error(`OpenAI vector dim ${vector.length} != configured ${config.dim} (model=${config.openaiModel})`);
  }

  return vector;
}

export async function embedTexts(
  texts: string[],
  config: EmbeddingConfig = loadEmbeddingConfig(),
  createClient: (apiKey: string, baseURL?: string) => { embeddings: { create: (input: {
    model: string; input: string[]; dimensions?: number
  }) => Promise<{ data: Array<{ index: number; embedding: number[] }> }> } } = createOpenAIClient
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (config.provider !== "openai") return texts.map((text) => deterministicEmbedding(text, config.dim));
  if (!config.openaiApiKey) {
    throw new Error("EMBEDDING_PROVIDER=openai but OPENAI_API_KEY is unset");
  }
  const response = await createClient(config.openaiApiKey, config.openaiBaseUrl).embeddings.create({
    model: config.openaiModel, input: texts, dimensions: config.dim
  });
  const vectors: Array<number[] | undefined> = new Array(texts.length);
  for (const item of response.data) {
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= texts.length
      || vectors[item.index]) throw new Error("OpenAI returned invalid embedding indexes");
    if (item.embedding.length !== config.dim) {
      throw new Error(`OpenAI vector dim ${item.embedding.length} != configured ${config.dim} (model=${config.openaiModel})`);
    }
    vectors[item.index] = item.embedding;
  }
  if (vectors.some((vector) => vector === undefined)) throw new Error("OpenAI returned incomplete embeddings");
  return vectors as number[][];
}

const QUERY_CACHE_LIMIT = 512;
const QUERY_CACHE_TTL_MS = 5 * 60_000;
const queryCache = new Map<string, { expiresAt: number; vector: Promise<number[]> }>();

export async function embedQueryText(
  text: string,
  config: EmbeddingConfig = loadEmbeddingConfig(),
  createClient: Parameters<typeof embedText>[2] = createOpenAIClient,
  now: () => number = Date.now
): Promise<number[]> {
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
  const key = JSON.stringify([config.provider, config.openaiModel, config.dim,
    config.openaiBaseUrl ?? null, normalized]);
  const cached = queryCache.get(key);
  if (cached && cached.expiresAt > now()) {
    queryCache.delete(key);
    queryCache.set(key, cached);
    return cached.vector;
  }
  queryCache.delete(key);
  const vector = embedText(normalized, config, createClient);
  queryCache.set(key, { expiresAt: now() + QUERY_CACHE_TTL_MS, vector });
  if (queryCache.size > QUERY_CACHE_LIMIT) {
    queryCache.delete(queryCache.keys().next().value!);
  }
  try {
    return await vector;
  } catch (error) {
    queryCache.delete(key);
    throw error;
  }
}

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
