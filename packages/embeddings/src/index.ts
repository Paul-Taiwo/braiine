import { request, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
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

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

export type EmbeddingProvider = "deterministic" | "openai" | "local";

export type EmbeddingConfig = {
  provider: EmbeddingProvider;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel: string;
  localModel: string;
  localRuntimeDir?: string;
  localModelDir?: string;
  localEmbeddingSocket?: string;
  dim: number;
};

export function loadEmbeddingConfig(): EmbeddingConfig {
  const providerRaw = (process.env.EMBEDDING_PROVIDER ?? "deterministic").toLowerCase();
  const provider: EmbeddingProvider =
    providerRaw === "openai" ? "openai" : providerRaw === "local" ? "local" : "deterministic";

  return {
    provider,
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL,
    openaiModel: process.env.OPENAI_EMBEDDING_MODEL ?? "text-embedding-3-small",
    localModel: process.env.LOCAL_EMBEDDING_MODEL ?? DEFAULT_LOCAL_EMBEDDING_MODEL,
    localRuntimeDir: process.env.ONE_BRAIN_EMBED_RUNTIME,
    localModelDir: process.env.ONE_BRAIN_EMBED_MODELS,
    localEmbeddingSocket: process.env.LOCAL_EMBEDDING_SOCKET,
    dim: Number(process.env.EMBEDDING_DIM ?? String(DEFAULT_EMBEDDING_DIM))
  };
}

const REMOTE_EMBED_TIMEOUT_MS = 30_000;
const LOCAL_RUNTIME_MISSING = "EMBEDDING_PROVIDER=local but the embedding runtime is not installed";

type LocalExtractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: true }
) => Promise<{ tolist: () => number[][] }>;

type LocalTransformers = {
  env: { cacheDir?: string };
  pipeline: (task: "feature-extraction", model: string, options: { dtype: "q8" }) => Promise<LocalExtractor>;
};

const localExtractors = new Map<string, Promise<LocalExtractor>>();

async function loadLocalExtractor(config: EmbeddingConfig): Promise<LocalExtractor> {
  const runtimeDir = config.localRuntimeDir;
  if (!runtimeDir) throw new Error(LOCAL_RUNTIME_MISSING);
  const key = JSON.stringify([runtimeDir, config.localModelDir ?? null, config.localModel]);
  const cached = localExtractors.get(key);
  if (cached) return cached;
  const extractor = (async () => {
    let transformers: LocalTransformers;
    try {
      const resolved = createRequire(join(runtimeDir, "package.json")).resolve("@huggingface/transformers");
      const loaded = (await import(pathToFileURL(resolved).href)) as LocalTransformers & { default?: LocalTransformers };
      transformers = loaded.env ? loaded : (loaded.default ?? loaded);
    } catch (error) {
      throw new Error(LOCAL_RUNTIME_MISSING, { cause: error });
    }
    if (config.localModelDir) transformers.env.cacheDir = config.localModelDir;
    return transformers.pipeline("feature-extraction", config.localModel, { dtype: "q8" });
  })();
  localExtractors.set(key, extractor);
  try {
    return await extractor;
  } catch (error) {
    localExtractors.delete(key);
    throw error;
  }
}

async function embedInProcess(texts: string[], config: EmbeddingConfig): Promise<number[][]> {
  const extractor = await loadLocalExtractor(config);
  const output = await extractor(texts, { pooling: "mean", normalize: true });
  return output.tolist();
}

function isVectorList(value: unknown, count: number): value is number[][] {
  return Array.isArray(value) && value.length === count
    && value.every((vector) => Array.isArray(vector) && vector.every((item) => typeof item === "number"));
}

function postOverSocket(socketPath: string, path: string, body: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request({
      socketPath,
      path,
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(REMOTE_EMBED_TIMEOUT_MS)
    }, resolve).on("error", reject).end(body);
  });
}

async function embedRemote(texts: string[], socketPath: string): Promise<number[][] | null> {
  try {
    const response = await postOverSocket(socketPath, "/embed", JSON.stringify({ texts }));
    if (response.statusCode !== 200) {
      response.destroy();
      return null;
    }
    const body: unknown = await json(response);
    const vectors = typeof body === "object" && body !== null && "vectors" in body ? body.vectors : null;
    return isVectorList(vectors, texts.length) ? vectors : null;
  } catch {
    return null;
  }
}

async function embedLocal(texts: string[], config: EmbeddingConfig): Promise<number[][]> {
  const remote = config.localEmbeddingSocket ? await embedRemote(texts, config.localEmbeddingSocket) : null;
  const vectors = remote ?? await embedInProcess(texts, config);
  if (vectors.length !== texts.length) {
    throw new Error(`Local model returned ${vectors.length} vectors for ${texts.length} texts (model=${config.localModel})`);
  }
  return vectors.map((vector) => {
    if (vector.length > config.dim) {
      throw new Error(`Local vector dim ${vector.length} > configured ${config.dim} (model=${config.localModel})`);
    }
    return vector.concat(new Array<number>(config.dim - vector.length).fill(0));
  });
}

export function createOpenAIClient(apiKey: string, baseURL?: string): OpenAI {
  return new OpenAI({ apiKey, baseURL });
}

export async function embedText(
  text: string,
  config: EmbeddingConfig = loadEmbeddingConfig(),
  createClient: (apiKey: string, baseURL?: string) => { embeddings: { create: (input: { model: string; input: string; dimensions?: number }) => Promise<{ data: Array<{ embedding: number[] }> }> } } = createOpenAIClient
): Promise<number[]> {
  if (config.provider === "local") {
    return (await embedLocal([text], config))[0]!;
  }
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
  if (config.provider === "local") return embedLocal(texts, config);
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
  const key = JSON.stringify([config.provider, config.openaiModel, config.localModel, config.dim,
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
