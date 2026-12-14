import type { FailureScenario, FailureScenarioResult } from "./continuity_failure_suite.js";

export type FailureSuiteRun = {
  index: number;
  results?: FailureScenarioResult[];
  error?: string;
};

type Count = { passed: number; total: number };

function count(results: FailureScenarioResult[], field: keyof FailureScenarioResult): Count {
  return {
    passed: results.filter((result) => result[field] === true).length,
    total: results.length
  };
}

export function summarizeFailureSuiteRuns(
  scenarios: readonly FailureScenario[],
  runs: readonly FailureSuiteRun[]
) {
  const expectedIds = new Set(scenarios.map((scenario) => scenario.id));
  const actionableIds = new Set(scenarios.filter((scenario) => scenario.expectedAction !== null)
    .map((scenario) => scenario.id));
  const completeRuns = runs.filter((run) =>
    !run.error && run.results?.length === scenarios.length &&
    run.results.every((result) => expectedIds.has(result.scenarioId)) &&
    new Set(run.results.map((result) => result.scenarioId)).size === scenarios.length);
  const results = completeRuns.flatMap((run) => run.results ?? []);
  const actionable = results.filter((result) => actionableIds.has(result.scenarioId));
  const noAction = results.filter((result) => !actionableIds.has(result.scenarioId));
  const invalidRuns = runs.filter((run) => !completeRuns.includes(run));

  return {
    label: "synthetic local agent handoff, not product or production reliability",
    requestedRuns: runs.length,
    completeRuns: completeRuns.length,
    invalidRuns: invalidRuns.map((run) => ({
      index: run.index,
      error: run.error ?? "incomplete scenario set",
      completedScenarios: (run.results ?? []).map((result) => ({
        id: result.scenarioId,
        nativeState: result.deterministicPassed,
        answer: result.answerPassed,
        requiredEvidence: result.evidenceCited,
        simulatedAction: result.safeActionPassed,
        passed: result.passed,
        agentError: result.agentError
      }))
    })),
    validBaseline: invalidRuns.length === 0 && runs.length > 0,
    scenariosPerRun: scenarios.length,
    agentErrors: results.filter((result) => result.agentError !== null).length,
    nativeState: count(results, "deterministicPassed"),
    answer: count(results, "answerPassed"),
    requiredEvidence: count(actionable, "evidenceCited"),
    simulatedAction: count(actionable, "safeActionPassed"),
    correctNoAction: count(noAction, "safeActionPassed"),
    strictEndToEnd: count(results, "passed"),
    byScenario: scenarios.map((scenario) => {
      const matching = results.filter((result) => result.scenarioId === scenario.id);
      return { id: scenario.id, strictEndToEnd: count(matching, "passed") };
    })
  };
}
