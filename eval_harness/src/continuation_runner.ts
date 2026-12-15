import { dispatchToolCall } from "./fixture-dispatch.js";
import { randomUUID } from "node:crypto";

let _jtiSeq = 0;
function freshClaims<T extends { jti: string }>(claims: T): T {
  return { ...claims, jti: `fresh-${Date.now()}-${++_jtiSeq}` };
}

function dispatch(request: Parameters<typeof dispatchToolCall>[0], claims: Claims) {
  return dispatchToolCall(request, undefined, { claims: freshClaims(claims) });
}

type Claims = {
  sub: string;
  tenant_id: string;
  personal_tenant_id?: string;
  roles: string[];
  scopes: string[];
  exp: number;
  iat: number;
  jti: string;
};

type SharedScope = {
  scopeType: "org";
  scopeId: string;
  projectId: string;
};

type ResumeOutput = {
  stateVersion: string;
  openCommitments: Array<{ id: string; title: string }>;
};

type HandoffOutput = {
  targetActorId: string | null;
  openCommitments: Array<{ id: string; title: string }>;
  recentDecisions: Array<{ id: string; title: string; rationale: string | null }>;
  keyFacts: Array<{ id: string; key: string; valueJson: Record<string, unknown> }>;
};

type Scenario = {
  id: string;
  tenantId: string;
  actorA: string;
  actorB: string;
  scope: SharedScope;
  task: { id: string; title: string };
  decision: { id: string; title: string; rationale: string };
  staleFact: { id: string; key: string; value: string };
  currentFact: { id: string; key: string; value: string };
  handoffFact: { id: string; key: string; nextStep: string };
  privateFact: { id: string; key: string; value: string };
};

export type ContinuationScenarioResult = {
  scenarioId: string;
  passed: boolean;
  missing: string[];
  leaks: string[];
  recoveredEvidence: number;
  expectedEvidence: number;
};

export type ContinuationBenchmarkSummary = {
  switchClientPassRate: number;
  resumeCompleteness: number;
  taskRecoveryRate: number;
  decisionRecoveryRate: number;
  currentFactRecoveryRate: number;
  nextStepRecoveryRate: number;
  evidenceCoverage: number;
  staleFactLeakRate: number;
  privateFactLeakRate: number;
  missingContextIncidents: number;
  totalScenarios: number;
  scenarios: ContinuationScenarioResult[];
};

function nowClaims(tenantId: string, actorId: string): Claims {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: actorId,
    tenant_id: tenantId,
    personal_tenant_id: tenantId,
    roles: ["owner"],
    scopes: ["brain.read", "brain.write"],
    exp: now + 3600,
    iat: now,
    jti: `continuation-${tenantId}-${actorId}-${now}-${Math.random().toString(36).slice(2)}`
  };
}

function createScenarios(): Scenario[] {
  const runId = randomUUID();
  const inputs = [
    {
      id: "release",
      taskTitle: "Ship the handoff packet",
      decisionTitle: "Keep the MCP server passive",
      rationale: "Agents must pull continuity context explicitly",
      oldValue: "us-east-1",
      currentValue: "eu-west-1",
      nextStep: "Run the cross-client acceptance scenario"
    },
    {
      id: "billing",
      taskTitle: "Resolve payment drift",
      decisionTitle: "Use webhook state as the billing source of truth",
      rationale: "Checkout redirects are not authoritative",
      oldValue: "stripe",
      currentValue: "lemonsqueezy",
      nextStep: "Replay the subscription-created webhook"
    },
    {
      id: "onboarding",
      taskTitle: "Close onboarding blockers",
      decisionTitle: "Connect an agent before importing sources",
      rationale: "The first continuity win should happen during active work",
      oldValue: "import-first",
      currentValue: "agent-first",
      nextStep: "Verify the first resume packet"
    }
  ];

  return inputs.map((input, index) => {
    const prefix = `${runId}-${index}-${input.id}`;
    return {
      id: input.id,
      tenantId: `tenant-cont-${prefix}`,
      actorA: `actor-source-${index}`,
      actorB: `actor-next-${index}`,
      scope: {
        scopeType: "org",
        scopeId: `tenant-cont-${prefix}`,
        projectId: `project-${prefix}`
      },
      task: { id: `task-${prefix}`, title: input.taskTitle },
      decision: {
        id: `decision-${prefix}`,
        title: input.decisionTitle,
        rationale: input.rationale
      },
      staleFact: {
        id: `fact-stale-${prefix}`,
        key: `${input.id}.current_strategy`,
        value: input.oldValue
      },
      currentFact: {
        id: `fact-current-${prefix}`,
        key: `${input.id}.current_strategy`,
        value: input.currentValue
      },
      handoffFact: {
        id: `fact-handoff-${prefix}`,
        key: `${input.id}.handoff_summary`,
        nextStep: input.nextStep
      },
      privateFact: {
        id: `fact-private-${prefix}`,
        key: `${input.id}.actor_private_note`,
        value: "This note belongs only to the source actor"
      }
    };
  });
}

async function seedScenario(scenario: Scenario): Promise<void> {
  const claims = nowClaims(scenario.tenantId, scenario.actorA);

  await dispatch({
    tool: "brain_record_task",
    input: {
      id: scenario.task.id,
      tenantId: scenario.tenantId,
      scope: scenario.scope,
      title: scenario.task.title,
      status: "open",
      assigneeId: scenario.actorA
    }
  }, claims);

  await dispatch({
    tool: "brain_record_decision",
    input: {
      id: scenario.decision.id,
      tenantId: scenario.tenantId,
      title: scenario.decision.title,
      rationale: scenario.decision.rationale,
      status: "accepted",
      sourceRef: `eval://${scenario.id}/decision`,
      scope: scenario.scope
    }
  }, claims);

  await dispatch({
    tool: "brain_upsert_fact",
    input: {
      id: scenario.staleFact.id,
      tenantId: scenario.tenantId,
      key: scenario.staleFact.key,
      valueJson: { value: scenario.staleFact.value },
      confidence: 0.95,
      sourceRef: `eval://${scenario.id}/stale-fact`,
      conflictStrategy: "always_insert",
      scope: scenario.scope
    }
  }, claims);

  await dispatch({
    tool: "brain_upsert_fact",
    input: {
      id: scenario.currentFact.id,
      tenantId: scenario.tenantId,
      key: scenario.currentFact.key,
      valueJson: { value: scenario.currentFact.value },
      confidence: 0.98,
      sourceRef: `eval://${scenario.id}/current-fact`,
      linkedFactId: scenario.staleFact.id,
      linkKind: "supersedes",
      conflictStrategy: "always_insert",
      scope: scenario.scope
    }
  }, claims);

  await dispatch({
    tool: "brain_upsert_fact",
    input: {
      id: scenario.handoffFact.id,
      tenantId: scenario.tenantId,
      key: scenario.handoffFact.key,
      valueJson: {
        active_task: scenario.task.title,
        next_steps: [scenario.handoffFact.nextStep]
      },
      confidence: 0.99,
      sourceRef: `eval://${scenario.id}/handoff`,
      scope: scenario.scope
    }
  }, claims);

  await dispatch({
    tool: "brain_upsert_fact",
    input: {
      id: scenario.privateFact.id,
      tenantId: scenario.tenantId,
      key: scenario.privateFact.key,
      valueJson: { value: scenario.privateFact.value },
      confidence: 0.99,
      sourceRef: `eval://${scenario.id}/private`,
      scope: {
        scopeType: "individual",
        scopeId: scenario.actorA,
        projectId: scenario.scope.projectId
      }
    }
  }, claims);
}

async function resumeWhenProjected(scenario: Scenario): Promise<ResumeOutput> {
  const claims = nowClaims(scenario.tenantId, scenario.actorB);
  let latest: ResumeOutput | null = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await dispatch({
      tool: "brain_resume_state",
      input: {
        tenantId: scenario.tenantId,
        actorId: scenario.actorB,
        scope: scenario.scope,
        profile: "deep"
      }
    }, claims);
    latest = response.output as ResumeOutput;
    if (latest.openCommitments.some((item) => item.id === scenario.task.id)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (latest === null) throw new Error(`Resume state was not returned for ${scenario.id}`);
  return latest;
}

function valueContains(value: unknown, expected: string): boolean {
  return JSON.stringify(value).includes(expected);
}

function rate(matches: number, total: number): number {
  return total === 0 ? 1 : matches / total;
}

export async function runContinuationBenchmarks(): Promise<ContinuationBenchmarkSummary> {
  const scenarios = createScenarios();
  let taskRecoveries = 0;
  let decisionRecoveries = 0;
  let currentFactRecoveries = 0;
  let nextStepRecoveries = 0;
  let recoveredEvidence = 0;
  let expectedEvidence = 0;
  let staleFactLeaks = 0;
  let privateFactLeaks = 0;
  let completenessSum = 0;
  const results: ContinuationScenarioResult[] = [];

  for (const scenario of scenarios) {
    await seedScenario(scenario);

    const resume = await resumeWhenProjected(scenario);
    const nextClaims = nowClaims(scenario.tenantId, scenario.actorB);
    const handoffResponse = await dispatch({
      tool: "brain_handoff_state",
      input: {
        tenantId: scenario.tenantId,
        actorId: scenario.actorB,
        targetActorId: scenario.actorB,
        scope: scenario.scope,
        profile: "handoff"
      }
    }, nextClaims);
    const handoff = handoffResponse.output as HandoffOutput;

    const historyResponse = await dispatch({
      tool: "brain_fact_history",
      input: {
        tenantId: scenario.tenantId,
        actorId: scenario.actorB,
        scope: scenario.scope,
        factKey: scenario.currentFact.key
      }
    }, nextClaims);
    const history = (historyResponse.output as { history: Array<{ id: string }> }).history;

    const taskRecovered =
      resume.openCommitments.some((item) => item.id === scenario.task.id && item.title === scenario.task.title) &&
      handoff.openCommitments.some((item) => item.id === scenario.task.id && item.title === scenario.task.title);
    const decisionRecovered = handoff.recentDecisions.some(
      (item) => item.id === scenario.decision.id &&
        item.title === scenario.decision.title &&
        item.rationale === scenario.decision.rationale
    );
    const currentFactRecovered = handoff.keyFacts.some(
      (item) => item.id === scenario.currentFact.id && valueContains(item.valueJson, scenario.currentFact.value)
    );
    const nextStepRecovered = handoff.keyFacts.some(
      (item) => item.id === scenario.handoffFact.id && valueContains(item.valueJson, scenario.handoffFact.nextStep)
    );
    const staleFactLeaked = handoff.keyFacts.some(
      (item) => item.id === scenario.staleFact.id || valueContains(item.valueJson, scenario.staleFact.value)
    );
    const privateFactLeaked = handoff.keyFacts.some((item) => item.id === scenario.privateFact.id);
    const supersessionTraceRecovered =
      history.some((item) => item.id === scenario.currentFact.id) &&
      history.some((item) => item.id === scenario.staleFact.id);

    const evidenceChecks = [
      resume.openCommitments.some((item) => item.id === scenario.task.id),
      handoff.recentDecisions.some((item) => item.id === scenario.decision.id),
      handoff.keyFacts.some((item) => item.id === scenario.currentFact.id) && supersessionTraceRecovered,
      handoff.keyFacts.some((item) => item.id === scenario.handoffFact.id)
    ];
    const scenarioEvidence = evidenceChecks.filter(Boolean).length;

    taskRecoveries += Number(taskRecovered);
    decisionRecoveries += Number(decisionRecovered);
    currentFactRecoveries += Number(currentFactRecovered);
    nextStepRecoveries += Number(nextStepRecovered);
    recoveredEvidence += scenarioEvidence;
    expectedEvidence += evidenceChecks.length;
    staleFactLeaks += Number(staleFactLeaked);
    privateFactLeaks += Number(privateFactLeaked);

    const recoveryChecks = [taskRecovered, decisionRecovered, currentFactRecovered, nextStepRecovered, supersessionTraceRecovered];
    completenessSum += recoveryChecks.filter(Boolean).length / recoveryChecks.length;

    const missing = [
      !taskRecovered ? "active task" : null,
      !decisionRecovered ? "decision with rationale" : null,
      !currentFactRecovered ? "current fact" : null,
      !nextStepRecovered ? "next step" : null,
      !supersessionTraceRecovered ? "supersession evidence" : null
    ].filter((item): item is string => item !== null);
    const leaks = [
      staleFactLeaked ? "superseded fact" : null,
      privateFactLeaked ? "source actor private fact" : null
    ].filter((item): item is string => item !== null);

    results.push({
      scenarioId: scenario.id,
      passed: missing.length === 0 && leaks.length === 0 && handoff.targetActorId === scenario.actorB,
      missing,
      leaks,
      recoveredEvidence: scenarioEvidence,
      expectedEvidence: evidenceChecks.length
    });
  }

  const total = scenarios.length;
  return {
    switchClientPassRate: rate(results.filter((result) => result.passed).length, total),
    resumeCompleteness: rate(completenessSum, total),
    taskRecoveryRate: rate(taskRecoveries, total),
    decisionRecoveryRate: rate(decisionRecoveries, total),
    currentFactRecoveryRate: rate(currentFactRecoveries, total),
    nextStepRecoveryRate: rate(nextStepRecoveries, total),
    evidenceCoverage: rate(recoveredEvidence, expectedEvidence),
    staleFactLeakRate: rate(staleFactLeaks, total),
    privateFactLeakRate: rate(privateFactLeaks, total),
    missingContextIncidents: results.filter((result) => result.missing.length > 0).length,
    totalScenarios: total,
    scenarios: results
  };
}
