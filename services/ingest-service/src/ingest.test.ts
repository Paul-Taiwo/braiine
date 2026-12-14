import { describe, expect, it, vi } from "vitest";
import { extractFromText, IngestExtractionError } from "./ingest.js";

describe("extractFromText", () => {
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
