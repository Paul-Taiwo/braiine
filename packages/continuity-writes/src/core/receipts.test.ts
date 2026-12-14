import { describe, expect, it } from "vitest";
import { readCommitReceipt, replayCommitReceipt } from "./receipts.js";

describe("commit receipts", () => {
  it("rejects a malformed stored result instead of replaying it as a successful write", () => {
    expect(() => readCommitReceipt({ id: "fact-1", revision: "2", changed: true }))
      .toThrowError(expect.objectContaining({ code: "IDEMPOTENCY_CONFLICT" }));
  });

  it("reads a valid stored result", () => {
    expect(readCommitReceipt({ id: "fact-1", revision: 2, changed: true,
      alreadyApplied: false })).toEqual({ id: "fact-1", revision: 2,
        changed: true, alreadyApplied: false });
  });

  it("replays only a receipt for the same payload", () => {
    const receipt = { payloadHash: "same", resultJson: { id: "fact-1", revision: 2,
      changed: true, alreadyApplied: false } };
    expect(replayCommitReceipt(receipt, "same", "different payload"))
      .toEqual({ id: "fact-1", revision: 2, changed: true, alreadyApplied: true });
    expect(() => replayCommitReceipt(receipt, "different", "different payload"))
      .toThrowError(expect.objectContaining({ code: "IDEMPOTENCY_CONFLICT" }));
  });
});
