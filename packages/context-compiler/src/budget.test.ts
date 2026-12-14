import { describe, expect, it } from "vitest";
import { selectEvidenceWithinBudget } from "./budget.js";

describe("context packet evidence budget", () => {
  it("drops one oversized fact while preserving a short decision and exact citations", () => {
    const selected = selectEvidenceWithinBudget(
      [{ id: "shared", text: "x".repeat(100_000) }],
      [{ id: "shared", text: "Do not replay deliveries" }],
      [],
      100
    );

    expect(selected.boundedFacts).toEqual([]);
    expect(selected.boundedDecisions).toEqual([{ id: "shared", text: "Do not replay deliveries" }]);
    expect(selected.boundedCitations).toEqual([{ id: "shared", ref: "decision://shared" }]);
    expect(selected.truncationApplied).toBe(true);
    expect(selected.droppedItems).toBe(1);
    expect(selected.estimatedTokens).toBeLessThanOrEqual(100);
  });
});
