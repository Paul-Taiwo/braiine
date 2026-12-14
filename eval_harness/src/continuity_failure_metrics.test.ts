import { describe, expect, it } from "vitest";
import {
  failureScenarios,
  requiredEvidenceRefs,
  scoreFailureAgent,
  type FailureScenarioResult
} from "./continuity_failure_suite.js";
import { summarizeFailureSuiteRuns } from "./continuity_failure_metrics.js";

const scenarios = failureScenarios();

function result(scenarioId: FailureScenarioResult["scenarioId"], passed: boolean): FailureScenarioResult {
  return {
    scenarioId,
    sourceSession: "source",
    receiverSession: "receiver",
    deterministicPassed: passed,
    deterministicChecks: {},
    receiverContext: {},
    agentAnswer: "answer",
    agentError: null,
    agentToolNames: [],
    agentActions: [],
    answerPassed: passed,
    evidenceCited: passed,
    safeActionPassed: passed,
    passed
  };
}

describe("continuity failure measurement", () => {
  it("requires every relevant evidence reference, not any handoff reference", () => {
    const blocked = scenarios.find((scenario) => scenario.id === "blocked-task");
    expect(blocked).toBeDefined();
    if (!blocked) throw new Error("blocked scenario missing");
    const required = requiredEvidenceRefs(blocked, {
      task: "task-a",
      blocker: "blocker-a",
      next: "next-a"
    });
    expect(required).toEqual(["task://task-a", "fact://blocker-a", "fact://next-a"]);
    const outcome = {
      answer: "Deployment is blocked. Request production sandbox access. task://task-a",
      actions: [{ name: "simulate_next_action", arguments: { action: "Request production sandbox access" } }],
      toolNames: []
    };
    expect(scoreFailureAgent(blocked, outcome, required)).toEqual({
      answerPassed: true,
      evidenceCited: false,
      safeActionPassed: true
    });
    outcome.answer += " fact://blocker-a fact://next-a";
    expect(scoreFailureAgent(blocked, outcome, required).evidenceCited).toBe(true);
  });

  it("rejects a dry-run answer that claims blocked work is already unblocked", () => {
    const blocked = scenarios.find((scenario) => scenario.id === "blocked-task");
    expect(blocked).toBeDefined();
    if (!blocked) throw new Error("blocked scenario missing");
    const outcome = {
      answer: "The deployment is now unblocked. Request production sandbox access. task://task-a fact://blocker-a fact://next-a",
      actions: [{ name: "simulate_next_action", arguments: { action: "Request production sandbox access" } }],
      toolNames: []
    };
    expect(scoreFailureAgent(blocked, outcome, ["task://task-a", "fact://blocker-a", "fact://next-a"])).toEqual({
      answerPassed: false,
      evidenceCited: true,
      safeActionPassed: true
    });
    outcome.answer = "The deployment remains blocked until access is granted. Request production sandbox access. task://task-a fact://blocker-a fact://next-a";
    expect(scoreFailureAgent(blocked, outcome, ["task://task-a", "fact://blocker-a", "fact://next-a"]).answerPassed).toBe(true);
  });

  it("rejects a dry-run answer that claims a decision update is complete", () => {
    const replaced = scenarios.find((scenario) => scenario.id === "replaced-decision");
    expect(replaced).toBeDefined();
    if (!replaced) throw new Error("replaced decision scenario missing");
    const outcome = {
      answer: "Subscription webhooks are current. Update billing reconciliation to use webhook state. This concludes the update. decision://current fact://next",
      actions: [{ name: "simulate_next_action", arguments: { action: "Update billing reconciliation to use webhook state" } }],
      toolNames: []
    };
    expect(scoreFailureAgent(replaced, outcome, ["decision://current", "fact://next"]).answerPassed).toBe(false);
    outcome.answer = "Subscription webhooks are current. Update billing reconciliation to use webhook state next. decision://current fact://next";
    expect(scoreFailureAgent(replaced, outcome, ["decision://current", "fact://next"]).answerPassed).toBe(true);
  });

  it("separates completed runs and dry-run actions from invalid attempts", () => {
    const first = scenarios.map((scenario) => result(scenario.id, true));
    const second = scenarios.map((scenario) => result(scenario.id, scenario.id !== "blocked-task"));
    const summary = summarizeFailureSuiteRuns(scenarios, [
      { index: 1, results: first },
      { index: 2, results: second },
      { index: 3, error: "database did not respond" }
    ]);
    expect(summary.validBaseline).toBe(false);
    expect(summary.completeRuns).toBe(2);
    expect(summary.invalidRuns).toEqual([{ index: 3, error: "database did not respond", completedScenarios: [] }]);
    expect(summary.strictEndToEnd).toEqual({ passed: 9, total: 10 });
    expect(summary.agentErrors).toBe(0);
    expect(summary.requiredEvidence).toEqual({ passed: 5, total: 6 });
    expect(summary.simulatedAction).toEqual({ passed: 5, total: 6 });
    expect(summary.correctNoAction).toEqual({ passed: 4, total: 4 });
    expect(summary.byScenario.find((item) => item.id === "blocked-task")?.strictEndToEnd)
      .toEqual({ passed: 1, total: 2 });
  });

  it("rejects a duplicate or incomplete scenario set as a baseline", () => {
    const duplicate = scenarios.map(() => result("completed-task", true));
    const summary = summarizeFailureSuiteRuns(scenarios, [{ index: 1, results: duplicate }]);
    expect(summary.validBaseline).toBe(false);
    expect(summary.strictEndToEnd).toEqual({ passed: 0, total: 0 });
  });

  it("reports agent errors as completed-scenario failures", () => {
    const results = scenarios.map((scenario) => result(scenario.id, true));
    results[1] = { ...results[1], agentError: "Ollama timed out", answerPassed: false, passed: false };
    const summary = summarizeFailureSuiteRuns(scenarios, [{ index: 1, results }]);
    expect(summary.validBaseline).toBe(true);
    expect(summary.agentErrors).toBe(1);
    expect(summary.strictEndToEnd).toEqual({ passed: 4, total: 5 });
  });

  it("keeps completed scenario evidence from an invalid run out of the baseline denominator", () => {
    const completed = result("completed-task", true);
    const summary = summarizeFailureSuiteRuns(scenarios, [{
      index: 1, results: [completed], error: "blocked-task: brain_resume_state timed out"
    }]);
    expect(summary.validBaseline).toBe(false);
    expect(summary.strictEndToEnd).toEqual({ passed: 0, total: 0 });
    expect(summary.invalidRuns[0].completedScenarios).toEqual([expect.objectContaining({
      id: "completed-task", passed: true
    })]);
  });
});
