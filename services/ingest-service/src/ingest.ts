import OpenAI from "openai";
import { z } from "zod";

const DEFAULT_INGEST_MODEL = "gpt-4o-mini";
const MAX_COMPLETION_TOKENS = 2048;

const EXTRACTION_PROMPT = [
  "You are extracting structured memory from a document.",
  "",
  "Extract only information explicitly present in the text into four arrays:",
  "1) facts: durable key/value claims",
  "2) decisions: explicit choices and rationale",
  "3) tasks: concrete next actions",
  "4) conventions: team norms or standards",
  "",
  "Return only valid JSON in this exact shape:",
  "{",
  '  "facts": [{ "key": string, "value": string, "confidence": number, "category"?: string, "memoryTier"?: "session" | "user" | "org", "validFrom"?: string (ISO 8601), "validUntil"?: string (ISO 8601), "supersedes"?: string (key of the fact this replaces) }],',
  '  "decisions": [{ "title": string, "rationale": string }],',
  '  "tasks": [{ "title": string, "status": "open" }],',
  '  "conventions": [{ "key": string, "value": string }],',
  '  "entities": [{ "type": "file"|"function"|"pr"|"adr"|"package"|"service", "name": string, "attrs": {} }],',
  '  "edges": [{ "from": string (entity name), "to": string (entity name), "kind": string }]',
  "}",
  "",
  "Rules:",
  "- Do not hallucinate details not present in the source text.",
  "- confidence must be in the range [0, 1].",
  "- Return empty arrays when no entries exist.",
  "- Keep outputs concise and high-signal.",
  '- If the input contains NOTHING worth persisting — routine narration, idle chatter, work already captured, or trivial confirmations — return exactly {"skip": true} and omit the other fields. Use this aggressively; missing a noise batch is fine, polluting the store with empty rows is not.',
  "- Set validFrom/validUntil only when the text explicitly states a time range (e.g. 'we used X until March', 'starting from Q2').",
  "- Set supersedes when the text explicitly replaces a previous fact (e.g. 'we switched from X to Y', 'changed to', 'now using').",
  "- ISO 8601 dates: use full datetime format e.g. '2024-03-01T00:00:00.000Z'.",
  "- Extract entities only when explicitly named (files, functions, PRs, services, packages, ADRs).",
  "- Extract edges only when the text explicitly states a relationship between two named entities.",
  "- Keep entity names short and canonical (e.g. 'auth.service.ts', 'getUserById', 'PR #42')."
].join("\n");

const extractedResponseSchema = z.object({
  facts: z.array(z.object({
    key: z.string().min(1),
    value: z.string().min(1),
    confidence: z.coerce.number().min(0).max(1),
    category: z.string().min(1).max(64).optional(),
    memoryTier: z.enum(["session", "user", "org"]).optional(),
    validFrom: z.string().datetime().optional(),
    validUntil: z.string().datetime().optional(),
    supersedes: z.string().optional() // key of the fact this replaces
  })).default([]),
  decisions: z.array(z.object({
    title: z.string().min(1),
    rationale: z.string().min(1)
  })).default([]),
  tasks: z.array(z.object({
    title: z.string().min(1),
    status: z.literal("open").optional()
  })).default([]),
  conventions: z.array(z.object({
    key: z.string().min(1),
    value: z.string().min(1)
  })).default([]),
  entities: z.array(z.object({
    type: z.enum(["file", "function", "pr", "adr", "package", "service"]),
    name: z.string().min(1),
    attrs: z.record(z.string(), z.unknown()).default({})
  })).default([]),
  edges: z.array(z.object({
    from: z.string().min(1),
    to: z.string().min(1),
    kind: z.string().min(1)
  })).default([]),
  /**
   * If true, the model judged the entire input as containing nothing worth
   * persisting (routine narration, stale work, idle chatter). The caller
   * short-circuits and writes nothing.
   */
  skip: z.boolean().optional()
});

type ExtractedResponse = z.infer<typeof extractedResponseSchema>;

export type ExtractedItemSets = {
  facts: Array<{ key: string; value: string; confidence: number; category?: string; memoryTier?: "session" | "user" | "org"; validFrom?: string; validUntil?: string; supersedes?: string }>;
  decisions: Array<{ title: string; rationale: string }>;
  tasks: Array<{ title: string; status: "open" }>;
  conventions: Array<{ key: string; value: string }>;
  entities: Array<{ type: "file" | "function" | "pr" | "adr" | "package" | "service"; name: string; attrs: Record<string, unknown> }>;
  edges: Array<{ from: string; to: string; kind: string }>;
};

export type IngestTextFormat = "markdown" | "plaintext" | "transcript";

type ChatCompletionClient = {
  chat: {
    completions: {
      create: (input: {
        model: string;
        response_format: { type: "json_object" };
        messages: Array<{ role: "system" | "user"; content: string }>;
        max_tokens: number;
        temperature: number;
      }) => Promise<{ choices: Array<{ message?: { content?: string | null } }> }>;
    };
  };
};

export type ExtractFromTextOptions = {
  model?: string;
  createClient?: () => ChatCompletionClient;
};

export class IngestExtractionError extends Error {
  readonly code = "TEMPORARY_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "IngestExtractionError";
  }
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\t/g, " ").replace(/[ ]{2,}/g, " ").trim();
}

function toKey(seed: string): string {
  return seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 120);
}

function dedupeBy<T>(rows: T[], keyFn: (row: T) => string): T[] {
  const seen = new Set<string>();
  const dedupedRows: T[] = [];

  for (const row of rows) {
    const dedupeKey = keyFn(row);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    dedupedRows.push(row);
  }

  return dedupedRows;
}

function createDefaultClient(): ChatCompletionClient {
  const apiKey = process.env.OPENAI_API_KEY;
  const baseURL = process.env.OPENAI_BASE_URL;

  if (!apiKey || apiKey.trim().length === 0) {
    throw new IngestExtractionError("OPENAI_API_KEY is not configured for brain.ingest_text");
  }

  return new OpenAI({ apiKey, baseURL });
}

function parseJsonObject(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new IngestExtractionError(
      `LLM extraction returned non-JSON content: ${(error as Error).message}`
    );
  }
}

/**
 * Empty result returned when the LLM signals there's nothing in the input
 * worth persisting. Surface as a normal extraction with zero rows so callers
 * can branch on counts without special-casing the skip path.
 */
const EMPTY_EXTRACTION: ExtractedItemSets = {
  facts: [],
  decisions: [],
  tasks: [],
  conventions: [],
  entities: [],
  edges: [],
};

function normalizeExtractedResponse(response: ExtractedResponse): ExtractedItemSets {
  const facts = response.facts
    .map((fact) => ({
      key: toKey(fact.key),
      value: normalizeWhitespace(fact.value),
      confidence: Number(fact.confidence.toFixed(3)),
      category: fact.category ? normalizeWhitespace(fact.category).slice(0, 64) : undefined,
      memoryTier: fact.memoryTier
    }))
    .filter((fact) => fact.key.length > 0 && fact.value.length > 0);

  const decisions = response.decisions
    .map((decision) => ({
      title: normalizeWhitespace(decision.title),
      rationale: normalizeWhitespace(decision.rationale)
    }))
    .filter((decision) => decision.title.length > 0);

  const tasks = response.tasks
    .map((task) => ({
      title: normalizeWhitespace(task.title),
      status: "open" as const
    }))
    .filter((task) => task.title.length > 0);

  const conventions = response.conventions
    .map((convention) => {
      const normalizedValue = normalizeWhitespace(convention.value);
      const normalizedKey = toKey(convention.key);
      const finalKey = normalizedKey.length > 0
        ? normalizedKey
        : `ingest.convention.${toKey(normalizedValue.split(" ").slice(0, 8).join(" "))}`;
      return {
        key: finalKey,
        value: normalizedValue
      };
    })
    .filter((convention) => convention.key.length > 0 && convention.value.length > 0);

  const entities = (response.entities ?? [])
    .filter((e) => e.name.length > 0);

  const edges = (response.edges ?? [])
    .filter((e) => e.from.length > 0 && e.to.length > 0 && e.kind.length > 0);

  return {
    facts: dedupeBy(facts, (row) => JSON.stringify([row.key, row.value])),
    decisions: dedupeBy(decisions, (row) => row.title),
    tasks: dedupeBy(tasks, (row) => row.title),
    conventions: dedupeBy(conventions, (row) => JSON.stringify([row.key, row.value])),
    entities,
    edges
  };
}

export async function extractFromText(
  content: string,
  format: IngestTextFormat = "markdown",
  options: ExtractFromTextOptions = {}
): Promise<ExtractedItemSets> {
  const normalizedContent = normalizeWhitespace(content);

  if (normalizedContent.length === 0) {
    return {
      facts: [],
      decisions: [],
      tasks: [],
      conventions: [],
      entities: [],
      edges: []
    };
  }

  const model = options.model ?? process.env.OPENAI_INGEST_MODEL ?? DEFAULT_INGEST_MODEL;
  const createClient = options.createClient ?? createDefaultClient;
  let client: ChatCompletionClient;
  try {
    client = createClient();
  } catch (error) {
    if (error instanceof IngestExtractionError) {
      throw error;
    }
    throw new IngestExtractionError(
      `LLM extraction unavailable: ${(error as Error).message ?? "client init failed"}`
    );
  }

  let rawContent = "";
  try {
    const completion = await client.chat.completions.create({
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: EXTRACTION_PROMPT
        },
        {
          role: "user",
          content: `Format: ${format}\n\n---\n\n${normalizedContent}`
        }
      ],
      max_tokens: MAX_COMPLETION_TOKENS,
      temperature: 0.1
    });
    rawContent = completion.choices[0]?.message?.content ?? "";
  } catch (error) {
    throw new IngestExtractionError(
      `LLM extraction unavailable: ${(error as Error).message ?? "request failed"}`
    );
  }

  if (rawContent.trim().length === 0) {
    throw new IngestExtractionError("LLM extraction returned empty content");
  }

  const parsedJson = parseJsonObject(rawContent);
  const extracted = extractedResponseSchema.parse(parsedJson);
  if (extracted.skip) return EMPTY_EXTRACTION;
  return normalizeExtractedResponse(extracted);
}
