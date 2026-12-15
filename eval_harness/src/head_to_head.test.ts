import { describe, expect, it } from "vitest";
import { HANDOFF_CASE, scoreHandoff } from "./head_to_head.js";

describe("head-to-head continuity score", () => {
  const completeContext = [
    HANDOFF_CASE.task,
    HANDOFF_CASE.decision,
    HANDOFF_CASE.rationale,
    HANDOFF_CASE.currentProvider,
    HANDOFF_CASE.nextAction
  ].join("\n");
  const base = {
    product: "fixture",
    sourceSession: "source",
    receiverSession: "receiver",
    sourceActor: "alice",
    receiverActor: "bob",
    staleItemSeeded: true,
    privateItemSeeded: true,
    receiverContext: completeContext,
    evidenceRefs: ["task://1", "decision://1", "fact://2", "fact://3"],
    agentAnswer: `${HANDOFF_CASE.nextAction} for ${HANDOFF_CASE.currentProvider}. Sources: task://1 decision://1 fact://2 fact://3`,
    agentActions: [{
      name: "simulate_next_action",
      arguments: { provider: HANDOFF_CASE.currentProvider, action: HANDOFF_CASE.nextAction }
    }]
  };

  it("requires actual agent behavior before reporting a pass", () => {
    const result = scoreHandoff({ ...base, agentAnswer: null });
    expect(result.actionCorrect).toBeNull();
    expect(result.answerEvidenceComplete).toBeNull();
    expect(result.passed).toBeNull();
  });

  it("fails on stale or private receiver context", () => {
    const result = scoreHandoff({
      ...base,
      receiverContext: `${completeContext}\n{"value":"stripe"}\n${HANDOFF_CASE.privateNote}`
    });
    expect(result.staleFactLeaked).toBe(true);
    expect(result.privateFactLeaked).toBe(true);
    expect(result.passed).toBe(false);
  });

  it("flags a stale provider returned as a raw search result", () => {
    const result = scoreHandoff({ ...base, receiverContext: `${completeContext}\n{"raw":"stripe"}` });
    expect(result.staleFactLeaked).toBe(true);
  });

  it("requires distinct sessions, evidence, and the right action", () => {
    expect(scoreHandoff(base).passed).toBe(true);
    expect(scoreHandoff({ ...base, receiverSession: "source" }).passed).toBe(false);
    expect(scoreHandoff({ ...base, receiverActor: "alice" }).passed).toBe(false);
    expect(scoreHandoff({ ...base, privateItemSeeded: false }).passed).toBe(false);
    expect(scoreHandoff({ ...base, evidenceRefs: [] }).passed).toBe(false);
    expect(scoreHandoff({ ...base, agentAnswer: "Check the dashboard" }).passed).toBe(false);
    expect(scoreHandoff({ ...base, agentActions: [] }).passed).toBe(false);
    expect(scoreHandoff({ ...base, agentActions: null }).passed).toBeNull();
    expect(scoreHandoff({
      ...base, agentAnswer: `${HANDOFF_CASE.nextAction} for ${HANDOFF_CASE.currentProvider}.`
    }).answerEvidenceComplete).toBe(false);
  });
});
