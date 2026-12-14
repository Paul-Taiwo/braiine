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

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
