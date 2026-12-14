import { describe, expect, it } from "vitest";
import { runContinuityFailureSuite } from "./continuity_failure_suite.js";

describe.skipIf(!process.env.DATABASE_URL)("continuity failure suite over native MCP", () => {
  it("preserves current work and isolation across fresh receiver processes", async () => {
    const results = await runContinuityFailureSuite();

    expect(results).toHaveLength(5);
    for (const result of results) {
      expect(result.sourceSession).not.toBe(result.receiverSession);
      expect(result.deterministicPassed, JSON.stringify(result, null, 2)).toBe(true);
      expect(result.passed).toBeNull();
    }
  }, 60_000);
});
