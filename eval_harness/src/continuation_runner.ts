import { dispatchToolCall } from "@one-brain/mcp-server";

let _jtiSeq = 0;
function freshClaims<T extends { jti: string }>(c: T): T {
  return { ...c, jti: `fresh-${Date.now()}-${++_jtiSeq}` };
}
function dispatch(req: Parameters<typeof dispatchToolCall>[0], claims: Claims) {
  return dispatchToolCall(req, undefined, { claims: freshClaims(claims) });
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

function nowClaims(tenantId: string, actorId: string): Claims {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: actorId,
    tenant_id: tenantId,
    personal_tenant_id: tenantId,
    roles: ["member"],
    scopes: ["brain.read", "brain.write"],
    exp: now + 3600,
    iat: now,
    jti: `continuation-${tenantId}-${actorId}-${now}-${Math.random().toString(36).slice(2)}`
  };
}

export type ContinuationBenchmarkSummary = {
  switchClientPassRate: number;
  resumeCompleteness: number;
  missingContextIncidents: number;
  totalScenarios: number;
};

export async function runContinuationBenchmarks(): Promise<ContinuationBenchmarkSummary> {
  const scenarios = [
    {
      id: "switch-client-team-a",
      tenantId: `tenant-cont-${Date.now()}-a`,
      actorA: "actor-a",
      actorB: "actor-b",
      scope: { scopeType: "org", scopeId: `team-${Date.now()}-a` } as const,
      title: "Ship handoff packet"
    },
    {
      id: "switch-client-team-b",
      tenantId: `tenant-cont-${Date.now()}-b`,
      actorA: "actor-c",
      actorB: "actor-d",
      scope: { scopeType: "org", scopeId: `team-${Date.now()}-b` } as const,
      title: "Resolve payment drift"
    },
    {
      id: "switch-client-team-c",
      tenantId: `tenant-cont-${Date.now()}-c`,
      actorA: "actor-e",
      actorB: "actor-f",
      scope: { scopeType: "org", scopeId: `team-${Date.now()}-c` } as const,
      title: "Close onboarding blockers"
    }
  ];

  let switchClientPasses = 0;
  let completenessSum = 0;
  let missingContextIncidents = 0;

  for (const scenario of scenarios) {
    const claimsA = nowClaims(scenario.tenantId, scenario.actorA);

    await dispatch({
        tool: "brain_capture_event",
        input: {
          tenantId: scenario.tenantId,
          actorId: scenario.actorA,
          scope: scenario.scope,
          eventType: "task.updated",
          payload: {
            id: `task-${scenario.id}`,
            title: scenario.title,
            status: "open",
            assigneeId: scenario.actorA
          },
          provenance: {
            idempotencyKey: `cont-${scenario.id}-${Date.now()}`
          }
        }
      }, claimsA );

    const resume = await dispatch({
        tool: "brain_resume_state",
        input: {
          tenantId: scenario.tenantId,
          actorId: scenario.actorB,
          scope: scenario.scope,
          profile: "standard"
        }
      }, nowClaims(scenario.tenantId, scenario.actorB) );

    const handoff = await dispatch({
        tool: "brain_handoff_state",
        input: {
          tenantId: scenario.tenantId,
          actorId: scenario.actorA,
          targetActorId: scenario.actorB,
          scope: scenario.scope,
          profile: "handoff"
        }
      }, claimsA );

    const resumeOutput = resume.output as {
      summary: string;
      stateVersion: string;
      scope?: { scopeType?: string; scopeId?: string };
    };
    const handoffOutput = handoff.output as {
      summary: string;
      handoffVersion: string;
      targetActorId?: string | null;
      scope?: { scopeType?: string; scopeId?: string };
    };

    const hasScopeSignal =
      resumeOutput.scope?.scopeType === scenario.scope.scopeType &&
      handoffOutput.scope?.scopeType === scenario.scope.scopeType;
    const hasVersionSignal =
      resumeOutput.stateVersion.length > 0 &&
      handoffOutput.handoffVersion.length > 0 &&
      resumeOutput.stateVersion !== "phase1-placeholder" &&
      handoffOutput.handoffVersion !== "phase1-placeholder";
    const hasTargetSignal =
      handoffOutput.targetActorId === scenario.actorB ||
      handoffOutput.summary.toLowerCase().includes(`handoff target: ${scenario.actorB}`);

    const scenarioPass = hasScopeSignal && hasVersionSignal && hasTargetSignal;
    if (scenarioPass) {
      switchClientPasses += 1;
    } else {
      missingContextIncidents += 1;
    }

    const completenessParts = [hasScopeSignal, hasVersionSignal, hasTargetSignal].filter(Boolean).length;
    completenessSum += completenessParts / 3;
  }

  return {
    switchClientPassRate: scenarios.length === 0 ? 1 : switchClientPasses / scenarios.length,
    resumeCompleteness: scenarios.length === 0 ? 1 : completenessSum / scenarios.length,
    missingContextIncidents,
    totalScenarios: scenarios.length
  };
}
