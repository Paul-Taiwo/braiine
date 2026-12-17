import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpToolNameSchema } from "@one-brain/contracts";
import { defaultClaims, handleMcpRequest } from "./mcp-server.js";

const ENV_KEYS = ["OPENAI_API_KEY", "STORAGE_BUCKET", "ONE_BRAIN_EXTRACTION"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.STORAGE_BUCKET = "bucket";
  delete process.env.ONE_BRAIN_EXTRACTION;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function listedNames(): Promise<string[]> {
  const listed = (await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, defaultClaims())) as {
    tools: Array<{ name: string }>;
  };
  return listed.tools.map((tool) => tool.name).sort();
}

const STORAGE_TOOLS = [
  "brain_skills_available",
  "brain_skill_read",
  "brain_skill_file",
  "brain_artifact_list",
  "brain_artifact_read"
];

describe("tools/list", () => {
  it("lists every tool the server can dispatch", async () => {
    expect(await listedNames()).toEqual([...McpToolNameSchema.options].sort());
  });

  it("hides brain_ingest_text when there is no OpenAI key", async () => {
    delete process.env.OPENAI_API_KEY;
    expect(await listedNames()).not.toContain("brain_ingest_text");
  });

  it("hides brain_ingest_text when ONE_BRAIN_EXTRACTION is off, even with a key", async () => {
    process.env.ONE_BRAIN_EXTRACTION = "off";
    expect(await listedNames()).not.toContain("brain_ingest_text");
  });

  it("hides the five skill and artifact tools when there is no storage bucket", async () => {
    delete process.env.STORAGE_BUCKET;
    const names = await listedNames();
    for (const tool of STORAGE_TOOLS) expect(names).not.toContain(tool);
    expect(names).toHaveLength(McpToolNameSchema.options.length - STORAGE_TOOLS.length);
  });
});

describe("tools/call", () => {
  it("refuses a call to a hidden tool", async () => {
    delete process.env.STORAGE_BUCKET;
    await expect(
      handleMcpRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "brain_skills_available", arguments: {} } },
        defaultClaims()
      )
    ).rejects.toMatchObject({ code: "TEMPORARY_UNAVAILABLE" });
  });
});
