import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCaptureHook, drainPairs } from "./capture.js";
import { defaultClaims } from "./mcp-server.js";

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ["OPENAI_API_KEY", "ONE_BRAIN_EXTRACTION"]) saved[key] = process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("capture hook", () => {
  it("buffers nothing when extraction is off", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.ONE_BRAIN_EXTRACTION = "off";
    const sessionId = "availability-off";
    const hook = buildCaptureHook(sessionId, defaultClaims());
    for (let i = 0; i < 12; i += 1) await hook(`tool_${i % 3}`, { i }, { ok: true });
    expect(await drainPairs(sessionId)).toEqual([]);
  });
});
