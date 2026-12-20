import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_SESSION_MAX_COMPLETION_TOKENS, AGENT_SESSION_PROMPT, AGENT_SESSION_TIMEOUT_MS, DEFAULT_AGENT_SESSION_MODEL, EXTRACTION_PROMPT, extractFromText, IngestExtractionError } from "./ingest.js";

async function systemMessageFor(format: "markdown" | "plaintext" | "transcript", agentSession?: boolean): Promise<string> {
  const create = vi.fn<(request: { messages: { role: string; content: string }[] }) => Promise<{
    choices: { message: { content: string } }[];
  }>>().mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ skip: true }) } }] });
  await extractFromText("some text", format, { agentSession, createClient: () => ({ chat: { completions: { create } } }) });
  return create.mock.calls[0]![0].messages[0]!.content;
}

type CreateRequest = Record<string, unknown>;

function clientReturning(extraction: Record<string, unknown>) {
  const create = vi.fn<(request: CreateRequest) => Promise<{ choices: { message: { content: string } }[] }>>()
    .mockResolvedValue({ choices: [{ message: { content: JSON.stringify(extraction) } }] });
  return { create, createClient: () => ({ chat: { completions: { create } } }) };
}

describe("extractFromText", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends the stronger model, a larger completion limit and no temperature for an agent session", async () => {
    const { create, createClient } = clientReturning({ skip: true });
    await extractFromText("some text", "transcript", { agentSession: true, createClient });
    const request = create.mock.calls[0]![0];
    expect(request.model).toBe(DEFAULT_AGENT_SESSION_MODEL);
    expect(request.max_completion_tokens).toBe(AGENT_SESSION_MAX_COMPLETION_TOKENS);
    expect(request).not.toHaveProperty("temperature");
    expect(request).not.toHaveProperty("max_tokens");
  });

  it("sends the small model, the small limit and a low temperature otherwise", async () => {
    const { create, createClient } = clientReturning({ skip: true });
    await extractFromText("some text", "markdown", { createClient });
    expect(create.mock.calls[0]![0]).toMatchObject({ model: "gpt-4o-mini", max_completion_tokens: 2048, temperature: 0.1 });
    expect(create.mock.calls[0]![0]).not.toHaveProperty("max_tokens");
  });

  it("lets OPENAI_CAPTURE_MODEL override the agent session model only", async () => {
    vi.stubEnv("OPENAI_CAPTURE_MODEL", "gpt-capture");
    const { create, createClient } = clientReturning({ skip: true });
    await extractFromText("some text", "transcript", { agentSession: true, createClient });
    await extractFromText("some text", "markdown", { createClient });
    expect(create.mock.calls.map(([request]) => request.model)).toEqual(["gpt-capture", "gpt-4o-mini"]);
  });

  it("lets OPENAI_INGEST_MODEL override the text model only", async () => {
    vi.stubEnv("OPENAI_INGEST_MODEL", "gpt-ingest");
    const { create, createClient } = clientReturning({ skip: true });
    await extractFromText("some text", "transcript", { agentSession: true, createClient });
    await extractFromText("some text", "markdown", { createClient });
    expect(create.mock.calls.map(([request]) => request.model)).toEqual([DEFAULT_AGENT_SESSION_MODEL, "gpt-ingest"]);
  });

  it("drops items the model marked as seen for an agent session only", async () => {
    const extraction = {
      facts: [
        { key: "old.fact", value: "already saved", confidence: 0.9, seen: true },
        { key: "new.fact", value: "fresh", confidence: 0.9, seen: false }
      ],
      decisions: [
        { title: "Old decision", rationale: "r", seen: true },
        { title: "New decision", rationale: "r", seen: false }
      ],
      tasks: [{ title: "Old task", status: "open", seen: true }, { title: "New task", status: "open", seen: false }],
      conventions: [{ key: "old.rule", value: "v", seen: true }, { key: "new.rule", value: "v" }]
    };
    const agent = await extractFromText("some text", "transcript", { agentSession: true, ...clientReturning(extraction) });
    expect(agent.facts.map((fact) => fact.key)).toEqual(["new.fact"]);
    expect(agent.decisions.map((decision) => decision.title)).toEqual(["New decision"]);
    expect(agent.tasks.map((task) => task.title)).toEqual(["New task"]);
    expect(agent.conventions.map((convention) => convention.key)).toEqual(["new.rule"]);
    const other = await extractFromText("some text", "markdown", clientReturning(extraction));
    expect(other.facts).toHaveLength(2);
    expect(other.decisions).toHaveLength(2);
    expect(other.tasks).toHaveLength(2);
    expect(other.conventions).toHaveLength(2);
  });

  it.each([
    ["an empty rationale", { rationale: "" }],
    ["a missing rationale", {}],
    ["a null rationale", { rationale: null }]
  ])("returns a decision with %s alongside the other items", async (_name, reason) => {
    const extraction = {
      facts: [{ key: "deploy.region", value: "Frankfurt", confidence: 0.9 }],
      decisions: [{ title: "Use Postgres", ...reason }, { title: "Ship weekly", rationale: "Predictable releases" }]
    };
    for (const agentSession of [true, false]) {
      const extracted = await extractFromText("some text", "transcript", { agentSession, ...clientReturning(extraction) });
      expect(extracted.facts.map((fact) => fact.key)).toEqual(["deploy.region"]);
      expect(extracted.decisions).toEqual([{ title: "Use Postgres" }, { title: "Ship weekly", rationale: "Predictable releases" }]);
    }
  });

  it("keeps an item whose seen value is not a boolean", async () => {
    const extracted = await extractFromText("some text", "transcript", {
      agentSession: true,
      ...clientReturning({ facts: [{ key: "a.b", value: "v", confidence: 0.9, seen: "yes" }, { key: "c.d", value: "v", confidence: 0.9, seen: null }] })
    });
    expect(extracted.facts.map((fact) => fact.key)).toEqual(["a.b", "c.d"]);
    expect(extracted.facts[0]).not.toHaveProperty("seen");
  });

  it("uses the agent-session prompt only when asked", async () => {
    expect(AGENT_SESSION_PROMPT).not.toBe(EXTRACTION_PROMPT);
    expect(await systemMessageFor("transcript", true)).toBe(AGENT_SESSION_PROMPT);
    for (const format of ["transcript", "plaintext", "markdown"] as const) {
      expect(await systemMessageFor(format)).toBe(EXTRACTION_PROMPT);
    }
  });

  it("passes a request timeout for an agent session only", async () => {
    const create = vi.fn<(request: object, options?: { timeout: number }) => Promise<{
      choices: { message: { content: string } }[];
    }>>().mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ skip: true }) } }] });
    const createClient = () => ({ chat: { completions: { create } } });
    await extractFromText("some text", "transcript", { agentSession: true, createClient });
    await extractFromText("some text", "transcript", { createClient });
    expect(create.mock.calls[0]![1]).toEqual({ timeout: AGENT_SESSION_TIMEOUT_MS });
    expect(create.mock.calls[1]![1]).toBeUndefined();
  });

  it("extracts and normalizes LLM JSON output", async () => {
    const completionCreate = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              facts: [
                { key: "Team Language", value: "TypeScript", confidence: 0.96 },
                { key: "Team Language", value: "TypeScript", confidence: 0.96 }
              ],
              decisions: [{ title: "Use Postgres", rationale: "Operability and maturity" }],
              tasks: [{ title: "Ship migration plan", status: "open" }],
              conventions: [{ key: "Code Style", value: "Always run pnpm validate before release." }]
            })
          }
        }
      ]
    }));

    const extracted = await extractFromText("dummy content", "markdown", {
      model: "gpt-test",
      createClient: () => ({
        chat: {
          completions: {
            create: completionCreate
          }
        }
      })
    });

    expect(completionCreate).toHaveBeenCalledTimes(1);
    expect(extracted.facts).toEqual([
      { key: "team.language", value: "TypeScript", confidence: 0.96 }
    ]);
    expect(extracted.decisions).toEqual([
      { title: "Use Postgres", rationale: "Operability and maturity" }
    ]);
    expect(extracted.tasks).toEqual([
      { title: "Ship migration plan", status: "open" }
    ]);
    expect(extracted.conventions).toEqual([
      { key: "code.style", value: "Always run pnpm validate before release." }
    ]);
  });

  it("returns empty extraction for empty content without calling LLM", async () => {
    const createClient = vi.fn(() => ({
      chat: {
        completions: {
          create: vi.fn()
        }
      }
    }));

    const extracted = await extractFromText("   \n\t ", "plaintext", {
      createClient
    });

    expect(extracted).toEqual({
      facts: [],
      decisions: [],
      tasks: [],
      conventions: [],
      entities: [],
      edges: []
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("throws TEMPORARY_UNAVAILABLE when model client cannot initialize", async () => {
    await expect(
      extractFromText("non-empty", "transcript", {
        createClient: () => {
          throw new Error("network unavailable");
        }
      })
    ).rejects.toMatchObject({
      code: "TEMPORARY_UNAVAILABLE"
    });
  });

  it("throws TEMPORARY_UNAVAILABLE on malformed model JSON", async () => {
    await expect(
      extractFromText("non-empty", "markdown", {
        createClient: () => ({
          chat: {
            completions: {
              create: async () => ({
                choices: [{ message: { content: "{not-json" } }]
              })
            }
          }
        })
      })
    ).rejects.toBeInstanceOf(IngestExtractionError);
  });
});
