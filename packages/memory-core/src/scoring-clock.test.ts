import { describe, expect, it } from "vitest";
import { withContinuityClock } from "@one-brain/continuity-writes";
import { typedRecencyScore } from "./scoring.js";

describe("retrieval clock", () => {
  it("scores recency against the shared continuity clock", () => {
    const instant = new Date("2020-01-02T03:04:05.000Z");
    expect(withContinuityClock(() => instant, () => typedRecencyScore(instant.toISOString(), "fact"))).toBe(1);
  });
});
