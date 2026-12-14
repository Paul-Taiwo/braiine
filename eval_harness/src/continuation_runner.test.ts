import { describe, expect, it } from "vitest";
import { runContinuationBenchmarks } from "./continuation_runner.js";
import { dispatchToolCall } from "./fixture-dispatch.js";
import { prisma, ensureTenant } from "@one-brain/ingest-service";
import { createHash } from "node:crypto";

let _jtiSeq = 0;
function nowClaims(tenantId: string, actorId: string) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: actorId,
    tenant_id: tenantId,
    personal_tenant_id: tenantId,
    roles: ["owner"] as string[],
    scopes: ["brain.read", "brain.write"] as string[],
    exp: now + 3600,
    iat: now,
    jti: `cont-${tenantId}-${actorId}-${now}-${++_jtiSeq}`
  };
}

function dispatch(req: Parameters<typeof dispatchToolCall>[0], claims: ReturnType<typeof nowClaims>) {
  return dispatchToolCall(req, undefined, { claims: { ...claims, jti: `cont-fresh-${Date.now()}-${++_jtiSeq}` } });
}

describe("continuation benchmarks", () => {
  it("measures switch-client continuity quality", async () => {
    const summary = await runContinuationBenchmarks();

    expect(summary.totalScenarios).toBeGreaterThanOrEqual(3);
    expect(summary.switchClientPassRate, JSON.stringify(summary, null, 2)).toBe(1);
    expect(summary.resumeCompleteness).toBe(1);
    expect(summary.taskRecoveryRate).toBe(1);
    expect(summary.decisionRecoveryRate).toBe(1);
    expect(summary.currentFactRecoveryRate).toBe(1);
    expect(summary.nextStepRecoveryRate).toBe(1);
    expect(summary.evidenceCoverage).toBe(1);
    expect(summary.staleFactLeakRate).toBe(0);
    expect(summary.privateFactLeakRate).toBe(0);
    expect(summary.missingContextIncidents).toBe(0);
  }, 30_000);
});

describe("convention propagation", () => {
  it("ingested convention is retrievable via get_conventions", async () => {
    const tenantId = `tenant-conv-${Date.now()}`;
    const scope = { scopeType: "org" as const, scopeId: `team-conv-${Date.now()}` };
    const claims = nowClaims(tenantId, "actor-conv");

    // Seed convention directly (mirrors what brain.ingest_text does internally
    // after LLM extraction — avoids OPENAI_API_KEY dependency in eval harness)
    await ensureTenant(tenantId);
    const convId = `conv_${createHash("sha256")
      .update(`${tenantId}:${scope.scopeType}:${scope.scopeId}:naming.variables`)
      .digest("hex")
      .slice(0, 16)}`;
    await prisma.convention.upsert({
      where: {
        tenantId_scopeType_scopeId_key_source: {
          tenantId,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          key: "naming.variables",
          source: "ingest://text"
        }
      },
      create: {
        id: convId,
        tenantId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        key: "naming.variables",
        value: "always use camelCase for variables",
        source: "ingest://text"
      },
      update: {
        value: "always use camelCase for variables",
        source: "ingest://text"
      }
    });

    // Retrieve conventions for the same scope via MCP tool
    const response = await dispatch({
        tool: "brain_get_conventions",
        input: {
          tenantId,
          actorId: "actor-conv",
          scope
        }
      }, claims);

    const output = response.output as {
      conventions: Array<{ key: string; value: string; source: string }>;
    };

    expect(output.conventions.length).toBeGreaterThan(0);
  });
});

describe("handoff completeness", () => {
  it("handoff_state returns seeded facts and decisions", async () => {
    const tenantId = `tenant-handoff-${Date.now()}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const projectId = `proj-handoff-${Date.now()}`;
    const scopeWithProject = { ...scope, projectId };
    const claims = nowClaims(tenantId, "actor-handoff");

    const factId = `fact-handoff-${Date.now()}`;
    const decisionId = `dec-handoff-${Date.now()}`;
    const taskId = `task-handoff-${Date.now()}`;

    // Seed a fact
    await dispatch({
        tool: "brain_upsert_fact",
        input: {
          id: factId,
          tenantId,
          key: "api.version",
          valueJson: { value: "v3" },
          confidence: 0.9,
          sourceRef: "eval://handoff-test",
          scope: scopeWithProject
        }
      }, claims);

    // Seed a decision
    await dispatch({
        tool: "brain_record_decision",
        input: {
          id: decisionId,
          tenantId,
          title: "Use REST over GraphQL",
          rationale: "Team familiarity and simpler caching",
          status: "open",
          scope: scopeWithProject
        }
      }, claims);

    // Record a task as done
    await dispatch({
        tool: "brain_record_task",
        input: {
          id: taskId,
          tenantId,
          title: "Implement API v3 endpoints",
          status: "done",
          scope: scopeWithProject
        }
      }, claims);

    // Write handoff fact
    await dispatch({
        tool: "brain_upsert_fact",
        input: {
          id: `${taskId}-handoff`,
          tenantId,
          key: `${taskId}.handoff_summary`,
          valueJson: {
            what_shipped: "API v3 endpoints",
            key_decisions: ["REST over GraphQL"],
            known_gaps: [],
            next_steps: ["Write integration tests"]
          },
          confidence: 0.95,
          sourceRef: "eval://handoff-test",
          scope: scopeWithProject
        }
      }, claims);

    // Call handoff_state
    const response = await dispatch({
        tool: "brain_handoff_state",
        input: {
          tenantId,
          actorId: "actor-handoff",
          targetActorId: "actor-next",
          scope: scopeWithProject,
          profile: "handoff"
        }
      }, claims);

    const output = response.output as {
      keyFacts: Array<{ id: string; key: string }>;
      recentDecisions: Array<{ id: string; title: string }>;
    };

    expect(output.keyFacts.length).toBeGreaterThan(0);
    expect(output.recentDecisions.length).toBeGreaterThan(0);
  });
});
