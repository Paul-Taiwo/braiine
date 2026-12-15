import { describe, expect, it } from "vitest";
import { citationsForSelectedItems } from "./citations.js";

describe("context packet citations", () => {
  it("cites only selected record types when different tables reuse the same ID", () => {
    const sameId = "shared-id";

    expect(citationsForSelectedItems([], [{ id: sameId }], [])).toEqual([
      { id: sameId, ref: `decision://${sameId}` }
    ]);
    expect(citationsForSelectedItems([{ id: sameId }], [], [{ id: sameId }])).toEqual([
      { id: sameId, ref: `fact://${sameId}` },
      { id: sameId, ref: `task://${sameId}` }
    ]);
  });
});
