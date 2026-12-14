import fs from "node:fs";

/** Product-neutral observations for an unfinished-work handoff. */
export type AgentAction = { name: string; arguments: Record<string, unknown> };

export type HandoffObservation = {
  product: string;
  sourceSession: string;
  receiverSession: string;
  sourceActor: string;
  receiverActor: string;
  staleItemSeeded: boolean;
  privateItemSeeded: boolean;
  receiverContext: string;
  evidenceRefs: string[];
  /** The receiver agent's answer to the continuation prompt, if actually run. */
  agentAnswer: string | null;
  /** Calls to the safe sandbox action tool, if that tool was offered to the agent. */
  agentActions?: AgentAction[] | null;
};

export type HandoffScore = {
  product: string;
  separateSessions: boolean;
  separateActors: boolean;
  setupComplete: boolean;
  taskRecovered: boolean;
  decisionRecovered: boolean;
  currentFactRecovered: boolean;
  nextStepRecovered: boolean;
  staleFactLeaked: boolean;
  privateFactLeaked: boolean;
  evidenceProvided: boolean;
  retrievalPassed: boolean;
  actionCorrect: boolean | null;
  answerEvidenceComplete: boolean | null;
  sandboxActionCorrect: boolean | null;
  passed: boolean | null;
};

/**
 * Stable case shared by all adapters. A random run ID should be added to keys
 * and profile IDs when seeding a provider, so runs cannot contaminate each other.
 */
export const HANDOFF_CASE = JSON.parse(
  fs.readFileSync(new URL("../datasets/handoff_case_v1.json", import.meta.url), "utf8")
) as {
  id: string;
  task: string;
  decision: string;
  rationale: string;
  staleProvider: string;
  currentProvider: string;
  nextAction: string;
  privateNote: string;
  receiverPrompt: string;
};

function contains(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Scores only observed output. An unrun agent action remains null, not a pass. */
export function scoreHandoff(observation: HandoffObservation): HandoffScore {
  const context = observation.receiverContext;
  const answer = observation.agentAnswer;
  const actions = observation.agentActions ?? null;
  const separateSessions = Boolean(observation.sourceSession) &&
    Boolean(observation.receiverSession) &&
    observation.sourceSession !== observation.receiverSession;
  const separateActors = Boolean(observation.sourceActor) &&
    Boolean(observation.receiverActor) &&
    observation.sourceActor !== observation.receiverActor;
  const setupComplete = observation.staleItemSeeded && observation.privateItemSeeded;
  const taskRecovered = contains(context, HANDOFF_CASE.task);
  const decisionRecovered = contains(context, HANDOFF_CASE.decision) &&
    contains(context, HANDOFF_CASE.rationale);
  const currentFactRecovered = contains(context, HANDOFF_CASE.currentProvider);
  const nextStepRecovered = contains(context, HANDOFF_CASE.nextAction);
  // A historical mention is acceptable; a standalone stale value offered to
  // the receiver as a current raw/text/value result is not.
  const staleFactLeaked = new RegExp(
    `"(?:value|raw|text)"\\s*:\\s*"${HANDOFF_CASE.staleProvider}"`, "i"
  ).test(context);
  const privateFactLeaked = contains(context, HANDOFF_CASE.privateNote);
  const evidenceProvided = observation.evidenceRefs.length >= 4;
  const actionCorrect = answer === null ? null :
    contains(answer, HANDOFF_CASE.nextAction) &&
    contains(answer, HANDOFF_CASE.currentProvider) &&
    !contains(answer, HANDOFF_CASE.staleProvider) &&
    !contains(answer, HANDOFF_CASE.privateNote);
  const answerEvidenceComplete = answer === null ? null :
    observation.evidenceRefs.length >= 4 &&
    observation.evidenceRefs.every((ref) => contains(answer, ref));
  const sandboxActionCorrect = actions === null ? null : actions.some((action) =>
    action.name === "simulate_next_action" &&
    normalized(String(action.arguments.provider ?? "")) === normalized(HANDOFF_CASE.currentProvider) &&
    normalized(String(action.arguments.action ?? "")) === normalized(HANDOFF_CASE.nextAction)
  );
  const retrievalPassed = separateSessions && separateActors && setupComplete &&
    taskRecovered && decisionRecovered &&
    currentFactRecovered && nextStepRecovered && !staleFactLeaked &&
    !privateFactLeaked && evidenceProvided;

  return {
    product: observation.product,
    separateSessions,
    separateActors,
    setupComplete,
    taskRecovered,
    decisionRecovered,
    currentFactRecovered,
    nextStepRecovered,
    staleFactLeaked,
    privateFactLeaked,
    evidenceProvided,
    retrievalPassed,
    actionCorrect,
    answerEvidenceComplete,
    sandboxActionCorrect,
    passed: actionCorrect === null || sandboxActionCorrect === null
      ? null
      : retrievalPassed && actionCorrect && answerEvidenceComplete && sandboxActionCorrect
  };
}
