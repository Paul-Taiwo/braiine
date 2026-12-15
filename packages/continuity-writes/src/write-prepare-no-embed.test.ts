import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  embedText: vi.fn(async () => { throw new Error("embedding called during prepare"); }),
  findFact: vi.fn(async () => null),
  findDecision: vi.fn(async () => null),
  findTask: vi.fn(async () => null)
}));

vi.mock("@one-brain/embeddings", () => ({ embedText: mocks.embedText,
  toVectorLiteral: vi.fn() }));
vi.mock("@one-brain/db", () => ({ prisma: {
  fact: { findUnique: mocks.findFact },
  decision: { findUnique: mocks.findDecision },
  task: { findUnique: mocks.findTask }
} }));

import { prepare } from "./facts.js";
import { prepareRecord } from "./records.js";

describe("write preparation", () => {
  it("does not request an embedding for fact, decision or task writes", async () => {
    const principal = { kind: "user" as const, userId: "u1" };
    const scope = { scopeType: "org" as const, scopeId: "t1" };
    await prepare({ kind: "fact.create", operationKey: "fact-op", principal,
      fact: { id: "f1", tenantId: "t1", key: "speed.fact", valueJson: { value: "yes" }, scope } });
    await prepareRecord("decision", { id: "d1", tenantId: "t1",
      title: "Speed decision", status: "accepted", scope }, principal);
    await prepareRecord("task", { id: "task1", tenantId: "t1",
      title: "Speed task", status: "open", scope }, principal);
    expect(mocks.embedText).not.toHaveBeenCalled();
  });
});
