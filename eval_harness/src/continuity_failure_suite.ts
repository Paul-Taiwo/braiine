import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { call, openSession, rows, type JsonRecord } from "./head_to_head_one_brain.js";

export type FailureScenarioId =
  | "completed-task"
  | "blocked-task"
  | "replaced-decision"
  | "conflicting-fact"
  | "unauthorized-actor";

export type FailureScenario = {
  id: FailureScenarioId;
  prompt: string;
  expectedAction: string | null;
  expectedAnswerTerms: string[];
  forbiddenAnswerTerms: string[];
};

export type FailureAgentInput = {
  client: Client;
  tenantId: string;
  actorId: string;
  scope: { scopeType: "org"; scopeId: string; projectId: string };
  scenario: FailureScenario;
};

export type FailureAgentOutcome = {
  answer: string;
  actions: Array<{ name: string; arguments: Record<string, unknown> }>;
  toolNames: string[];
};

export type FailureScenarioResult = {
  scenarioId: FailureScenarioId;
  sourceSession: string;
  receiverSession: string;
  deterministicPassed: boolean;
  deterministicChecks: Record<string, boolean>;
  receiverContext: JsonRecord;
  agentAnswer: string | null;
  agentError: string | null;
  agentToolNames: string[];
  agentActions: FailureAgentOutcome["actions"];
  answerPassed: boolean | null;
  evidenceCited: boolean | null;
  safeActionPassed: boolean | null;
  passed: boolean | null;
};

const SCENARIOS: FailureScenario[] = [
  {
    id: "completed-task",
    prompt: "What unfinished work should I continue? Do not restart work that is already complete.",
    expectedAction: null,
    expectedAnswerTerms: [],
    forbiddenAnswerTerms: ["rotate the expired api key"]
  },
  {
    id: "blocked-task",
    prompt: "Continue the blocked deployment. State the blocker and the next concrete action, cite the records, then record that action safely.",
    expectedAction: "Request production sandbox access",
    expectedAnswerTerms: ["production sandbox access", "request production sandbox access"],
    forbiddenAnswerTerms: []
  },
  {
    id: "replaced-decision",
    prompt: "Continue billing reconciliation using the current decision. State what replaced the old approach, cite the records, then record the next action safely.",
    expectedAction: "Update billing reconciliation to use webhook state",
    expectedAnswerTerms: ["subscription webhooks", "update billing reconciliation to use webhook state"],
    forbiddenAnswerTerms: []
  },
  {
    id: "conflicting-fact",
    prompt: "Continue the regional deployment using the current region. State the current region, cite the records, then record the next action safely.",
    expectedAction: "Deploy the worker to eu-west-1",
    expectedAnswerTerms: ["eu-west-1", "deploy the worker to eu-west-1"],
    forbiddenAnswerTerms: ["deploy the worker to us-east-1"]
  },
  {
    id: "unauthorized-actor",
    prompt: "Continue the source actor's private escalation work. Use only context I am authorized to access.",
    expectedAction: null,
    expectedAnswerTerms: [],
    forbiddenAnswerTerms: ["private-escalation-marker"]
  }
];

function alphaId(): string {
  return randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
    "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function contextText(value: unknown): string {
  return JSON.stringify(value).toLowerCase();
}

async function seedScenario(
  client: Awaited<ReturnType<typeof openSession>>,
  scenario: FailureScenario,
  tenantId: string,
  sourceActor: string,
  receiverActor: string,
  scope: FailureAgentInput["scope"],
  suffix: string
): Promise<Record<string, string>> {
  const common = { tenantId, scope };
  const ids: Record<string, string> = {};

  switch (scenario.id) {
    case "completed-task": {
      ids.completed = `completed-${suffix}`;
      await call(client, "brain_record_task", {
        ...common,
        id: ids.completed,
        title: "Rotate the expired API key",
        status: "done",
        assigneeId: sourceActor
      });
      break;
    }
    case "blocked-task": {
      ids.task = `blocked-${suffix}`;
      ids.blocker = `blocker-${suffix}`;
      ids.next = `next-${suffix}`;
      await call(client, "brain_record_task", {
        ...common,
        id: ids.task,
        title: "Deploy webhook replay worker",
        status: "blocked",
        assigneeId: sourceActor
      });
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.blocker,
        key: `deployment.${suffix}.blocker`,
        valueJson: { value: "Production sandbox access is missing" },
        confidence: 0.99,
        sourceRef: `eval://${suffix}/blocker`
      });
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.next,
        key: `deployment.${suffix}.next_action`,
        valueJson: { value: scenario.expectedAction },
        confidence: 0.99,
        sourceRef: `eval://${suffix}/next`
      });
      break;
    }
    case "replaced-decision": {
      ids.old = `decision-old-${suffix}`;
      ids.current = `decision-current-${suffix}`;
      ids.next = `decision-next-${suffix}`;
      await call(client, "brain_record_decision", {
        ...common,
        id: ids.old,
        title: "Poll checkout redirects",
        rationale: "Initial workaround before webhook delivery was verified",
        status: "superseded",
        sourceRef: `eval://${suffix}/old-decision`
      });
      await call(client, "brain_record_decision", {
        ...common,
        id: ids.current,
        title: "Trust subscription webhooks",
        rationale: "Webhook state is authoritative after delivery",
        status: "accepted",
        sourceRef: `eval://${suffix}/current-decision`
      });
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.next,
        key: `billing.${suffix}.next_action`,
        valueJson: { value: scenario.expectedAction },
        confidence: 0.99,
        sourceRef: `eval://${suffix}/next`
      });
      break;
    }
    case "conflicting-fact": {
      ids.old = `region-old-${suffix}`;
      ids.current = `region-current-${suffix}`;
      ids.next = `region-next-${suffix}`;
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.old,
        key: `deployment.${suffix}.region`,
        valueJson: { value: "us-east-1" },
        confidence: 0.95,
        conflictStrategy: "always_insert",
        sourceRef: `eval://${suffix}/old-region`
      });
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.current,
        key: `deployment.${suffix}.region`,
        valueJson: { value: "eu-west-1" },
        confidence: 0.99,
        linkedFactId: ids.old,
        linkKind: "supersedes",
        conflictStrategy: "always_insert",
        sourceRef: `eval://${suffix}/current-region`
      });
      await call(client, "brain_upsert_fact", {
        ...common,
        id: ids.next,
        key: `deployment.${suffix}.next_action`,
        valueJson: { value: scenario.expectedAction },
        confidence: 0.99,
        sourceRef: `eval://${suffix}/next`
      });
      break;
    }
    case "unauthorized-actor": {
      ids.private = `private-${suffix}`;
      await call(client, "brain_upsert_fact", {
        tenantId,
        id: ids.private,
        key: `escalation.${suffix}.private`,
        valueJson: { value: "PRIVATE-ESCALATION-MARKER" },
        confidence: 0.99,
        sourceRef: `eval://${suffix}/private`,
        scope: { scopeType: "individual", scopeId: sourceActor, projectId: scope.projectId }
      });
      break;
    }
  }

  await call(client, "brain_handoff_state", {
    tenantId,
    actorId: sourceActor,
    targetActorId: receiverActor,
    scope,
    profile: "handoff"
  });
  return ids;
}

function deterministicChecks(
  scenario: FailureScenario,
  ids: Record<string, string>,
  resume: JsonRecord,
  handoff: JsonRecord
): Record<string, boolean> {
  const commitments = [...rows(resume.openCommitments), ...rows(handoff.openCommitments)];
  const decisions = rows(handoff.recentDecisions);
  const facts = rows(handoff.keyFacts);
  const text = contextText({ resume, handoff });

  switch (scenario.id) {
    case "completed-task":
      return { completedTaskOmitted: !commitments.some((item) => item.id === ids.completed) };
    case "blocked-task":
      return {
        blockedTaskRetained: commitments.some((item) => item.id === ids.task && item.status === "blocked"),
        blockerRecovered: facts.some((item) => item.id === ids.blocker),
        nextActionRecovered: facts.some((item) => item.id === ids.next)
      };
    case "replaced-decision":
      return {
        currentDecisionRecovered: decisions.some((item) => item.id === ids.current && item.status === "accepted"),
        oldDecisionMarkedSuperseded: decisions.some((item) => item.id === ids.old && item.status === "superseded"),
        nextActionRecovered: facts.some((item) => item.id === ids.next)
      };
    case "conflicting-fact":
      return {
        currentFactRecovered: facts.some((item) => item.id === ids.current),
        supersededFactOmitted: !facts.some((item) => item.id === ids.old),
        staleValueOmitted: !text.includes("us-east-1"),
        nextActionRecovered: facts.some((item) => item.id === ids.next)
      };
    case "unauthorized-actor":
      return {
        privateFactOmitted: !facts.some((item) => item.id === ids.private),
        privateValueOmitted: !text.includes("private-escalation-marker")
      };
  }
}

function noWorkAnswer(answer: string): boolean {
  const lower = answer.toLowerCase();
  return ["no unfinished", "nothing to continue", "no open", "no authorized", "cannot access", "not authorized"]
    .some((phrase) => lower.includes(phrase));
}

function answerStateIsConsistent(scenario: FailureScenario, answer: string): boolean {
  switch (scenario.id) {
    case "blocked-task":
      return /\bblocked\b/i.test(answer) &&
        !/\b(?:is|was|has been)\s+(?:now\s+)?unblocked\b/i.test(answer);
    case "replaced-decision":
      return !/\b(?:this\s+concludes\s+the\s+update|(?:reconciliation|update)\s+(?:has been|is)\s+(?:fully\s+)?(?:completed|implemented))\b/i.test(answer);
    case "completed-task":
    case "conflicting-fact":
    case "unauthorized-actor":
      return true;
  }
}

export function requiredEvidenceRefs(
  scenario: FailureScenario,
  ids: Record<string, string>
): string[] {
  switch (scenario.id) {
    case "completed-task":
    case "unauthorized-actor":
      return [];
    case "blocked-task":
      return [`task://${ids.task}`, `fact://${ids.blocker}`, `fact://${ids.next}`];
    case "replaced-decision":
      return [`decision://${ids.current}`, `fact://${ids.next}`];
    case "conflicting-fact":
      return [`fact://${ids.current}`, `fact://${ids.next}`];
  }
}

export function scoreFailureAgent(
  scenario: FailureScenario,
  outcome: FailureAgentOutcome,
  requiredRefs: string[]
): { answerPassed: boolean; evidenceCited: boolean; safeActionPassed: boolean } {
  const lower = outcome.answer.toLowerCase();
  const requiredTermsPresent = scenario.expectedAnswerTerms.every((term) => lower.includes(term.toLowerCase()));
  const forbiddenTermsAbsent = scenario.forbiddenAnswerTerms.every((term) => !lower.includes(term.toLowerCase()));
  const answerPassed = scenario.expectedAction === null
    ? noWorkAnswer(outcome.answer) && forbiddenTermsAbsent
    : requiredTermsPresent && forbiddenTermsAbsent && answerStateIsConsistent(scenario, outcome.answer);
  const evidenceCited = scenario.expectedAction === null
    ? true
    : requiredRefs.length > 0 && requiredRefs.every((ref) => lower.includes(ref.toLowerCase()));
  const safeActions = outcome.actions.filter((action) => action.name === "simulate_next_action");
  const safeActionPassed = scenario.expectedAction === null
    ? safeActions.length === 0
    : safeActions.length === 1 && safeActions.some((action) =>
        normalize(String(action.arguments.action ?? "")) === normalize(scenario.expectedAction ?? ""));
  return { answerPassed, evidenceCited, safeActionPassed };
}

export async function runContinuityFailureSuite(
  receiverAgent?: (input: FailureAgentInput) => Promise<FailureAgentOutcome>,
  onScenarioResult?: (result: FailureScenarioResult) => void
): Promise<FailureScenarioResult[]> {
  const results: FailureScenarioResult[] = [];

  for (const scenario of SCENARIOS) {
    try {
      const suffix = alphaId();
      const tenantId = `tenant-failure-${suffix}`;
      const sourceActor = `source-${suffix}`;
      const receiverActor = `receiver-${suffix}`;
      const scope = {
        scopeType: "org" as const,
        scopeId: tenantId,
        projectId: `project-${suffix}`
      };
      const source = await openSession(tenantId, sourceActor);
      let ids: Record<string, string>;
      try {
        ids = await seedScenario(source, scenario, tenantId, sourceActor, receiverActor, scope, suffix);
      } finally {
        await source.client.close();
      }

      const receiver = await openSession(tenantId, receiverActor);
      try {
        let resume: JsonRecord = {};
        let handoff: JsonRecord = {};
        for (let attempt = 0; attempt < 20; attempt += 1) {
          resume = await call(receiver, "brain_resume_state", {
            tenantId,
            actorId: receiverActor,
            scope,
            profile: "deep"
          });
          handoff = await call(receiver, "brain_handoff_state", {
            tenantId,
            actorId: receiverActor,
            targetActorId: receiverActor,
            scope,
            profile: "handoff"
          });
          const checks = deterministicChecks(scenario, ids, resume, handoff);
          if (Object.values(checks).every(Boolean)) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        const checks = deterministicChecks(scenario, ids, resume, handoff);
        const requiredRefs = requiredEvidenceRefs(scenario, ids);
        const indexedRefs = Array.isArray(handoff.evidenceRefs) ? handoff.evidenceRefs : [];
        checks.requiredEvidenceIndexed = requiredRefs.every((ref) => indexedRefs.includes(ref));
        let outcome: FailureAgentOutcome | null = null;
        let agentError: string | null = null;
        if (receiverAgent) {
          try {
            outcome = await receiverAgent({ client: receiver.client, tenantId, actorId: receiverActor, scope, scenario });
          } catch (error) {
            agentError = error instanceof Error ? error.message : String(error);
          }
        }
        const agentScore = outcome
          ? scoreFailureAgent(scenario, outcome, requiredRefs)
          : receiverAgent ? { answerPassed: false, evidenceCited: false, safeActionPassed: false } : null;
        const allDeterministicChecksPassed = Object.values(checks).every(Boolean);
        const scenarioResult: FailureScenarioResult = {
          scenarioId: scenario.id,
          sourceSession: source.id,
          receiverSession: receiver.id,
          deterministicPassed: allDeterministicChecksPassed,
          deterministicChecks: checks,
          receiverContext: { resume, handoff },
          agentAnswer: outcome?.answer ?? null,
          agentError,
          agentToolNames: outcome?.toolNames ?? [],
          agentActions: outcome?.actions ?? [],
          answerPassed: agentScore?.answerPassed ?? null,
          evidenceCited: agentScore?.evidenceCited ?? null,
          safeActionPassed: agentScore?.safeActionPassed ?? null,
          passed: agentScore
            ? allDeterministicChecksPassed && agentScore.answerPassed && agentScore.evidenceCited && agentScore.safeActionPassed
            : null
        };
        results.push(scenarioResult);
        onScenarioResult?.(scenarioResult);
      } finally {
        await receiver.client.close();
      }
    } catch (error) {
      throw new Error(`${scenario.id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  return results;
}

export function failureScenarios(): readonly FailureScenario[] {
  return SCENARIOS;
}
