import { describe, expect, it } from "vitest";
import { runEval } from "../../eval_harness/src/index.js";

describe("Sprint 0 demo readiness", () => {
  it("produces a context packet for demo flow", async () => {
    const [result] = await runEval([
      {
        id: "demo-ready",
        input: {
          tenantId: "tenant-demo",
          actorId: "actor-demo",
          task: "prepare sprint 0 demo",
          scope: { channels: ["slack", "notion"] },
          budget: { maxTokens: 1200, mode: "balanced" }
        },
        expectedSummaryIncludes: "prepare sprint 0 demo"
      }
    ]);

    expect(result?.passed).toBe(true);
  });
});
