import OpenAI from "openai";
import { z } from "zod";

const DEFAULT_INGEST_MODEL = "gpt-4o-mini";
export const DEFAULT_AGENT_SESSION_MODEL = "gpt-6.1-terra";
const MAX_COMPLETION_TOKENS = 2048;
export const AGENT_SESSION_MAX_COMPLETION_TOKENS = 8000;
export const AGENT_SESSION_TIMEOUT_MS = 60_000;

export const EXTRACTION_PROMPT = [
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

export const AGENT_SESSION_PROMPT = [
  "You read a transcript of a person working with an AI coding agent and decide what, if anything, a teammate must still know after the session is over. The transcript holds what the person typed (\"User:\") and the tools the agent ran with their results. The agent's replies are not in it.",
  "",
  "Most transcripts hold nothing to keep. Code, file contents, commands and their output are already in the repository or are gone once the session ends. Keep only knowledge that lives in people's heads:",
  "",
  "- decisions: a choice the person made or confirmed about how the product, the system or the team works, with the reason they gave. \"We use X because Y\", \"we will not support X\", \"it happens on Thursday at 22:00 because Y\" are decisions, not facts. The title states the choice as a full sentence. Not a decision: a step the agent took, an edit, a fix, a commit, or anything the person merely asked the agent to do.",
  "- tasks: work that a named colleague or the team must do AFTER this session. \"Dana still has to renew the certificate before 1 March\" is a task, not a fact. The title starts with the colleague's name, then what, then by when if stated. Not a task: what the person asked the agent to do, what the agent did or is doing, or anything whose owner would be \"the user\".",
  "- conventions: a standing rule the person stated for how the team works from now on.",
  "- facts: other lasting knowledge about the project, its systems, its customers or its people, that the person stated or a tool result shows, and that cannot be read from the code: where something runs, where a login is kept, who owns what, a limit, a legal duty, what an investigation found, a number that was measured. Put everything about one subject into ONE fact. key: a short stable name for the subject, in lower case with dots. value: one or two full sentences that make sense on their own, with the names, numbers and dates.",
  "",
  "Record each thing once, in one kind only.",
  "",
  "The transcript may begin with a list headed \"Already recorded\". Judge the transcript exactly as you would without that list. Then, for every item you return, add \"seen\": true when an entry on the list already says the same thing, and \"seen\": false when it is new.",
  "",
  "Never keep: file contents or code; what a file, a schema, a config or a list of files contains; how the code works; paths of files that were read or edited; commands; test, lint, build or deploy output; version numbers read from output; local development settings; the state of the work (\"lint is red\", \"the deploy succeeded\", \"tests pass\"); a description of what the session is about or what the person asked for.",
  "",
  "If the person only asked for routine work (run tests, fix lint, format, rename, a small edit, a typo), return exactly {\"skip\": true}.",
  "If nothing passes the rules above, return exactly {\"skip\": true}.",
  "",
  "Otherwise return only JSON in this shape, with empty arrays for kinds that have nothing:",
  "{ \"facts\": [{ \"key\": string, \"value\": string, \"confidence\": number between 0 and 1, \"seen\": boolean }], \"decisions\": [{ \"title\": string, \"rationale\": string, \"seen\": boolean }], \"tasks\": [{ \"title\": string, \"status\": \"open\", \"seen\": boolean }], \"conventions\": [{ \"key\": string, \"value\": string }], \"entities\": [], \"edges\": [] }",
  "Use only what is in the transcript. Do not add details."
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
    supersedes: z.string().optional(),
    seen: z.unknown()
  })).default([]),
  decisions: z.array(z.object({
    title: z.string().min(1),
    rationale: z.string().nullish(),
    seen: z.unknown()
  })).default([]),
  tasks: z.array(z.object({
    title: z.string().min(1),
    status: z.literal("open").optional(),
    seen: z.unknown()
  })).default([]),
  conventions: z.array(z.object({
    key: z.string().min(1),
    value: z.string().min(1),
    seen: z.unknown()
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
  decisions: Array<{ title: string; rationale?: string }>;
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
        max_completion_tokens: number;
        temperature?: number;
      }, options?: { timeout: number }) => Promise<{ choices: Array<{ message?: { content?: string | null } }> }>;
    };
  };
};

export type ExtractFromTextOptions = {
  model?: string;
  createClient?: () => ChatCompletionClient;
  agentSession?: boolean;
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

function withoutSeen(response: ExtractedResponse): ExtractedResponse {
  return {
    ...response,
    facts: response.facts.filter((fact) => fact.seen !== true),
    decisions: response.decisions.filter((decision) => decision.seen !== true),
    tasks: response.tasks.filter((task) => task.seen !== true),
    conventions: response.conventions.filter((convention) => convention.seen !== true)
  };
}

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
      rationale: normalizeWhitespace(decision.rationale ?? "") || undefined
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

  const model = options.model ?? (options.agentSession
    ? process.env.OPENAI_CAPTURE_MODEL ?? DEFAULT_AGENT_SESSION_MODEL
    : process.env.OPENAI_INGEST_MODEL ?? DEFAULT_INGEST_MODEL);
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
          content: options.agentSession ? AGENT_SESSION_PROMPT : EXTRACTION_PROMPT
        },
        {
          role: "user",
          content: `Format: ${format}\n\n---\n\n${normalizedContent}`
        }
      ],
      ...(options.agentSession
        ? { max_completion_tokens: AGENT_SESSION_MAX_COMPLETION_TOKENS }
        : { max_completion_tokens: MAX_COMPLETION_TOKENS, temperature: 0.1 })
    }, options.agentSession ? { timeout: AGENT_SESSION_TIMEOUT_MS } : undefined);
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
  return normalizeExtractedResponse(options.agentSession ? withoutSeen(extracted) : extracted);
}
