import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hasPiiInPacket, runM3Evaluation } from "./m3_runner.js";

describe("PII gate", () => {
  it("does not confuse a UUID reference with a phone number", () => {
    expect(hasPiiInPacket({ citation: "fact://12345678-1234-1234-1234-123456789012" })).toBe(false);
  });

  it("still detects contact details in packet text", () => {
    expect(hasPiiInPacket({ facts: [{ text: "Call +1 (415) 555-0123" }] })).toBe(true);
    expect(hasPiiInPacket({ facts: [{ text: "Email alice@example.com" }] })).toBe(true);
  });
});

const pilotsDir = path.resolve(fileURLToPath(new URL("../../pilots", import.meta.url)));
const pilotsExist = await fs.access(pilotsDir).then(() => true).catch(() => false);

describe.skipIf(!pilotsExist)("m3 evaluation harness", () => {
  it("produces gate summary and passes baseline suites", async () => {
    const result = await runM3Evaluation();
    expect(result.pass).toBe(true);
    expect(result.summaryPath).toContain("summary.json");
  }, 30_000);
});
