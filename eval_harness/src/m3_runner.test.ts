import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runM3Evaluation } from "./m3_runner.js";

const pilotsDir = path.resolve(fileURLToPath(new URL("../../pilots", import.meta.url)));
const pilotsExist = await fs.access(pilotsDir).then(() => true).catch(() => false);

describe.skipIf(!pilotsExist)("m3 evaluation harness", () => {
  it("produces gate summary and passes baseline suites", async () => {
    const result = await runM3Evaluation();
    expect(result.pass).toBe(true);
    expect(result.summaryPath).toContain("summary.json");
  });
});
