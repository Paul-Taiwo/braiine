import { describe, expect, it } from "vitest";
import { vectorsByFor, type LocalConfig, type SearchMode } from "./home.js";
import { applyAnswers, askSetup } from "./setup.js";

function config(mode: SearchMode = "text", overrides: Partial<LocalConfig> = {}): LocalConfig {
  return {
    version: 1,
    email: null,
    userId: "user",
    tenantId: "tenant",
    search: { mode, vectorsBy: vectorsByFor(mode), generation: 1 },
    extraction: false,
    openaiApiKey: null,
    database: { port: 1, password: "x" },
    server: { port: 2 },
    migratedWith: null,
    ...overrides,
  };
}

function scripted(replies: string[]) {
  const questions: string[] = [];
  const said: string[] = [];
  const queue = [...replies];
  return {
    questions,
    said,
    io: {
      ask: async (question: string) => {
        questions.push(question);
        return queue.shift() ?? "";
      },
      say: (line: string) => {
        said.push(line);
      },
    },
  };
}

describe("askSetup", () => {
  it("keeps everything on Enter", async () => {
    const current = config("openai", { email: "me@example.com", openaiApiKey: "sk-kept", extraction: true });
    const { io } = scripted([]);
    expect(await askSetup(current, io)).toEqual({ email: "me@example.com", mode: "openai", openaiApiKey: "sk-kept", extraction: true });
  });

  it.each(["constructor", "toString", "4", "abc"])("keeps the current mode for the answer %s", async (reply) => {
    const { io } = scripted(["", reply]);
    expect((await askSetup(config("local"), io)).mode).toBe("local");
  });

  it("keeps the defaults on Enter when there is no config", async () => {
    const { io } = scripted([]);
    expect(await askSetup(null, io)).toEqual({ email: null, mode: "text", openaiApiKey: null, extraction: false });
  });

  it("skips an email that is still invalid on the second try", async () => {
    const { io, questions } = scripted(["nope", "still nope"]);
    const answers = await askSetup(null, io);
    expect(answers.email).toBeNull();
    expect(questions.filter((question) => question === questions[0])).toHaveLength(2);
  });

  it("falls back to text when choice 3 gets no key", async () => {
    const { io } = scripted(["", "3", ""]);
    expect(await askSetup(null, io)).toMatchObject({ mode: "text", openaiApiKey: null });
  });

  it("never turns extraction on without a key", async () => {
    const { io } = scripted(["", "1", "y", ""]);
    expect(await askSetup(null, io)).toMatchObject({ extraction: false, openaiApiKey: null });
  });

  it("asks for the key once when choice 3 and extraction both need it", async () => {
    const { io, questions } = scripted(["", "3", "sk-new", "y"]);
    expect(await askSetup(null, io)).toMatchObject({ mode: "openai", openaiApiKey: "sk-new", extraction: true });
    expect(questions.filter((question) => question.startsWith("OpenAI API key"))).toHaveLength(1);
  });

  it("asks for the key when only extraction needs it", async () => {
    const { io } = scripted(["", "1", "y", "sk-extract"]);
    expect(await askSetup(null, io)).toMatchObject({ mode: "text", openaiApiKey: "sk-extract", extraction: true });
  });

  it("does not store the OpenAI key when neither embeddings nor extraction use it", async () => {
    const current = config("openai", { openaiApiKey: "sk-old" });
    const { io } = scripted(["", "2", "", "n"]);
    expect(await askSetup(current, io)).toMatchObject({ mode: "local", openaiApiKey: null, extraction: false });
  });
});

describe("applyAnswers", () => {
  const same = { email: null, openaiApiKey: null, extraction: false };

  it("asks for a re-embed only when the vector source changes", () => {
    const results = [
      applyAnswers(config("text"), { ...same, mode: "local" }),
      applyAnswers(config("local"), { ...same, mode: "local" }),
      applyAnswers(config("local"), { ...same, mode: "openai" }),
      applyAnswers(config("text"), { ...same, mode: "text" }),
    ];
    expect(results.map((result) => result.reembed)).toEqual([true, false, true, false]);
  });

  it("asks for a re-embed when a pending one is abandoned", () => {
    const pending = config("local", { search: { mode: "local", vectorsBy: vectorsByFor("text"), generation: 3 } });
    const result = applyAnswers(pending, { ...same, mode: "text" });
    expect(result.reembed).toBe(true);
    expect(result.config.search.generation).toBe(4);
  });

  it("raises the generation by one on a re-embed and leaves it alone otherwise", () => {
    expect(applyAnswers(config("text"), { ...same, mode: "local" }).config.search.generation).toBe(2);
    expect(applyAnswers(config("local"), { ...same, mode: "local" }).config.search.generation).toBe(1);
  });

  it("keeps the old vector source until the re-embed finishes", () => {
    const { config: next } = applyAnswers(config("text"), { ...same, mode: "local" });
    expect(next.search).toEqual({ mode: "local", vectorsBy: vectorsByFor("text"), generation: 2 });
  });

  it("returns a new config and does not change the one it was given", () => {
    const current = config("text");
    const before = JSON.stringify(current);
    const { config: next } = applyAnswers(current, { email: "me@example.com", mode: "local", openaiApiKey: null, extraction: false });
    expect(JSON.stringify(current)).toBe(before);
    expect(next).not.toBe(current);
    expect(next.email).toBe("me@example.com");
  });
});
