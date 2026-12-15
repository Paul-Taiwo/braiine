import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { buildDefaultRegistry, dispatchToolCall } from "./index.js";
import { buildLifecycleKeys, coerceIdentity, deriveLifecycleContext } from "./helpers.js";
import { TOOL_DEFINITIONS } from "./mcp-server.js";
import { ensureTenant, prisma } from "@one-brain/ingest-service";
import { upsertDecision, upsertFact } from "@one-brain/continuity-writes/test-fixtures";
import { ensureTestMembership } from "./test-membership.js";

let _jtiSeq = 0;
const claims = {
  sub: "a1",
  tenant_id: "t1",
  personal_tenant_id: "t1",
  roles: ["owner"],
  scopes: ["brain.read", "brain.write"],
  exp: Math.floor(Date.now() / 1000) + 3600,
  iat: Math.floor(Date.now() / 1000),
  jti: "jti-mcp-test"
};

// Wrapper: auto-generates a fresh unique jti on every call. Bearer tokens are
// reusable, but the JTIs in each test stay distinct to keep diagnostics clean
// if we ever wire replay protection back in.
async function call(
  req: Parameters<typeof dispatchToolCall>[0],
  claimsOverride: typeof claims = claims,
  registry?: Parameters<typeof dispatchToolCall>[1]
): ReturnType<typeof dispatchToolCall> {
  const freshClaims = { ...claimsOverride, jti: `jti-mcp-${Date.now()}-${++_jtiSeq}` };
  await ensureTestMembership(freshClaims);
  return dispatchToolCall(req, registry, { claims: freshClaims });
}

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });
  // Clean up any stale ACL rules left by previous test runs
  await prisma.aclRule.deleteMany({ where: { tenantId: "t1", subjectId: "a1" } });
}, 30_000);

describe("tool annotations", () => {
  it("every tool ships annotations so clients don't fall back to pessimistic defaults", () => {
    const missing = TOOL_DEFINITIONS.filter((t) => !t.annotations).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it("read tools advertise readOnlyHint=true so clients can auto-run them", () => {
    const reads = TOOL_DEFINITIONS.filter((t) => t.name.startsWith("brain_") && (
      t.name === "brain_search" ||
      t.name === "brain_context_packet" ||
      t.name === "brain_resume_state" ||
      t.name === "brain_handoff_state" ||
      t.name === "brain_get_conventions" ||
      t.name === "brain_skills_available"
    ));
    expect(reads).not.toHaveLength(0);
    for (const t of reads) {
      expect(t.annotations?.readOnlyHint, `${t.name} should be readOnly`).toBe(true);
    }
  });

  it("writes are declared non-read-only and non-open-world", () => {
    const writes = TOOL_DEFINITIONS.filter((t) =>
      t.name === "brain_upsert_fact" ||
      t.name === "brain_record_decision" ||
      t.name === "brain_record_task" ||
      t.name === "brain_ingest_text" ||
      t.name === "brain_setup_capture"
    );
    expect(writes).not.toHaveLength(0);
    for (const t of writes) {
      expect(t.annotations?.readOnlyHint, `${t.name}`).toBe(false);
      expect(t.annotations?.openWorldHint, `${t.name}`).toBe(false);
    }
  });
});

describe("mcp server registry", () => {
  it("does not let a planted lifecycle event cancel another actor's task write", async () => {
    const victimId = `victim-${randomUUID()}`;
    const attackerId = `attacker-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    const victimClaims = { ...claims, sub: victimId };
    await ensureTestMembership(victimClaims);
    await ensureTestMembership({ ...claims, sub: attackerId, roles: ["member"] });
    const taskInput = { id: taskId, tenantId: "t1", title: "Preserve this task",
      status: "open", operationId: randomUUID(),
      scope: { scopeType: "individual", scopeId: victimId } };
    const normalized = coerceIdentity(taskInput, victimClaims);
    const context = deriveLifecycleContext(normalized, victimId, victimClaims);
    const { idBase } = buildLifecycleKeys("brain_record_task", context, normalized);
    await prisma.eventLog.create({ data: { id: `evt_${randomUUID()}`,
      tenantId: "t1", scopeType: "org", scopeId: "t1",
      eventType: "tool_call.success", actorId: attackerId,
      sourceRef: "tool://brain_capture_event", sourceType: "mcp",
      idempotencyKey: `${idBase}_tool_call.success` } });

    const result = await call({ tool: "brain_record_task", input: taskInput }, victimClaims);
    expect(result.output).toMatchObject({ ok: true, id: taskId });
    expect(await prisma.task.findFirst({ where: { tenantId: "t1", id: taskId } })).not.toBeNull();
  });

  it("rejects lifecycle event types supplied to brain_capture_event", async () => {
    const actorId = `capture-${randomUUID()}`;
    await expect(call({ tool: "brain_capture_event", input: {
      tenantId: "t1", actorId, scope: { scopeType: "individual", scopeId: actorId },
      eventType: "tool_call.success", payload: {},
      provenance: { idempotencyKey: `spoof-${randomUUID()}` }
    } }, { ...claims, sub: actorId })).rejects.toMatchObject({ code: "POLICY_DENIED" });
  });

  it("returns context packet payload", async () => {
    const result = await call({
      tool: "brain_context_packet",
      input: {
        tenantId: "t1",
        actorId: "a1",
        task: "prepare renewal brief",
        scope: { projectId: "p1", channels: ["slack"] },
        budget: { maxTokens: 1200, mode: "balanced" }
      }
    });

    expect(result.tool).toBe("brain_context_packet");
    const output = result.output as { packetId: string; summary: string; citations: unknown[] };
    expect(output.packetId).toContain("pkt_");
    expect(output.summary).toContain("prepare renewal brief");
    expect(Array.isArray(output.citations)).toBe(true);
  });

  it("accepts feedback payload", async () => {
    const result = await call({
      tool: "brain_feedback",
      input: {
        tenantId: "t1",
        actorId: "a1",
        packetId: "pkt_1",
        rating: 4,
        note: "good"
      }
    });

    expect(result.tool).toBe("brain_feedback");
    expect((result.output as { ok: boolean }).ok).toBe(true);
  });

  it("returns handoff nudge when task is done without handoff summary", async () => {
    const taskId = `task-done-${Date.now()}`;
    const result = await call({
        tool: "brain_record_task",
        input: {
          id: taskId,
          tenantId: "t1",
          title: "Finalize launch",
          status: "done",
          scope: { scopeType: "org", scopeId: "t1", projectId: "jet-game" }
        }
      }, claims);

    const output = result.output as { nextActionRequired?: string; handoffTemplate?: { key?: string } };
    expect(output.nextActionRequired).toBe("write_handoff");
    expect(output.handoffTemplate?.key).toContain(".handoff_summary");
  });

  it("does not return handoff nudge when handoff summary already exists", async () => {
    const taskId = `task-done-with-handoff-${Date.now()}`;

    await upsertFact({
      id: `fact-handoff-${Date.now()}`,
      tenantId: "t1",
      key: `${taskId}.handoff_summary`,
      valueJson: {
        what_shipped: "Finalize launch",
        key_decisions: ["A"],
        next_steps: ["B"]
      },
      confidence: 0.95,
      sourceRef: "team:t1"
    });

    const result = await call({
        tool: "brain_record_task",
        input: {
          id: taskId,
          tenantId: "t1",
          title: "Finalize launch",
          status: "done",
          scope: { scopeType: "org", scopeId: "t1", projectId: "jet-game" }
        }
      }, claims);

    const output = result.output as { nextActionRequired?: string; _hints?: Array<{ type?: string }> };
    expect(output.nextActionRequired).toBeUndefined();
    expect(output._hints?.some((hint) => hint.type === "handoff_reminder")).not.toBe(true);
  });

  it("returns contract error code for tenant mismatch", async () => {
    await expect(
      call({
          tool: "brain_search",
          input: {
            tenantId: "wrong-tenant",
            actorId: "a1",
            query: "pipeline",
            scope: { channels: [] },
            limit: 5
          }
        }, claims)
    ).rejects.toMatchObject({ code: "TENANT_MISMATCH" });
  });

  it("returns budget error code when max tokens is too low", async () => {
    await expect(
      call({
          tool: "brain_context_packet",
          input: {
            tenantId: "t1",
            actorId: "a1",
            task: "prepare renewal brief",
            scope: { channels: ["slack"] },
            budget: { maxTokens: 20, mode: "balanced" }
          }
        }, claims)
    ).rejects.toMatchObject({ code: "BUDGET_TOO_LOW" });
  });

  it("returns unauthorized scope when actor lacks read scope", async () => {
    await expect(
      call({
          tool: "brain_search",
          input: {
            tenantId: "t1",
            actorId: "a1",
            query: "renewal",
            scope: { channels: [] },
            limit: 5
          }
        }, { ...claims, scopes: ["brain.write"] })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
  });

  it("enforces ACL deny rule and blocks tool", async () => {
    await ensureTenant("t1");
    const aclId = `acl-${Date.now()}`;
    await prisma.aclRule.upsert({
      where: { id: aclId },
      create: { id: aclId, tenantId: "t1", resourceType: "tool", resourceId: "brain_search", subjectType: "principal", subjectId: "a1", effect: "deny" },
      update: {}
    });

    await expect(
      call({
          tool: "brain_search",
          input: {
            tenantId: "t1",
            actorId: "a1",
            query: "renewal",
            scope: { channels: [] },
            limit: 5
          }
        })
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });

    await prisma.aclRule.deleteMany({ where: { tenantId: "t1", subjectId: "a1", resourceId: "brain_search" } });
  });

  it("redacts pii from context packet output", async () => {
    await upsertFact({
      id: `fact-pii-${Date.now()}`,
      tenantId: "t1",
      key: "customer.contact",
      valueJson: { email: "user@example.com", phone: "+2348012345678" }
    });

    const result = await call({
        tool: "brain_context_packet",
        input: {
          tenantId: "t1",
          actorId: "a1",
          task: "contact details",
          scope: { projectId: "test-project", channels: [] },
          budget: { maxTokens: 1200, mode: "balanced" }
        }
      }, claims);

    const serialized = JSON.stringify(result.output);
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain("+2348012345678");
  });

  it("persists policy decision traces", async () => {
    await call({
        tool: "brain_search",
        input: {
          tenantId: "t1",
          actorId: "a1",
          query: "renewal",
          scope: { projectId: "test-project", channels: [] },
          limit: 5
        }
      }, claims);

    const count = await prisma.packetTrace.count({ where: { tenantId: "t1" } });
    expect(count).toBeGreaterThan(0);
  });

  it("captures tool lifecycle start and success events", async () => {
    const actorId = `a1-lifecycle-success-${Date.now()}`;
    const task = `capture lifecycle success ${Date.now()}`;

    await call({
        tool: "brain_context_packet",
        input: {
          tenantId: "t1",
          actorId,
          task,
          scope: {
            scopeType: "org",
            scopeId: "team-lifecycle-1",
            projectId: "proj-lifecycle-1"
          },
          budget: { maxTokens: 1200, mode: "balanced" }
        }
      }, { ...claims, sub: actorId });

    const lifecycleRows = await prisma.eventLog.findMany({
      where: { tenantId: "t1", sourceRef: "tool://brain_context_packet", actorId },
      orderBy: { createdAt: "asc" },
      select: { eventType: true, payloadJson: true, provenanceJson: true }
    });

    const eventTypes = lifecycleRows.map((row) => row.eventType);
    expect(eventTypes).toContain("tool_call.start");
    expect(eventTypes).toContain("tool_call.success");
    expect(eventTypes).not.toContain("tool_call.failure");

    const successRow = lifecycleRows.find((row) => row.eventType === "tool_call.success");
    const successPayload = successRow?.payloadJson as Record<string, unknown> | null;
    const successProvenance = successRow?.provenanceJson as Record<string, unknown> | null;
    expect(successRow).toBeDefined();
    expect(successPayload?.tenantId).toBe("t1");
    expect(successPayload?.actorId).toBe(actorId);
    expect(successPayload?.scope).toMatchObject({ scopeType: "org", scopeId: "team-lifecycle-1" });
    expect(successPayload?.tool).toBe("brain_context_packet");
    expect(typeof successPayload?.startedAt).toBe("string");
    expect(typeof successPayload?.finishedAt).toBe("string");
    expect(typeof successPayload?.latencyMs).toBe("number");
    expect(successPayload?.latencyMs as number).toBeGreaterThanOrEqual(0);
    expect(successProvenance?.correlationKey).toBeTruthy();

    await call({ tool: "brain_context_packet", input: {
      tenantId: "t1", actorId, task,
      scope: { scopeType: "org", scopeId: "team-lifecycle-1", projectId: "proj-lifecycle-1" },
      budget: { maxTokens: 1200, mode: "balanced" }
    } }, { ...claims, sub: actorId });
    const repeated = await prisma.eventLog.findMany({ where: {
      tenantId: "t1", sourceRef: "tool://brain_context_packet", actorId },
      select: { id: true, eventType: true, provenanceJson: true } });
    expect(repeated.filter((row) => row.eventType === "tool_call.start")).toHaveLength(2);
    expect(repeated.filter((row) => row.eventType === "tool_call.success")).toHaveLength(2);
    expect(new Set(repeated.map((row) => row.id)).size).toBe(4);
    expect(new Set(repeated.map((row) => (row.provenanceJson as Record<string, unknown>).correlationKey)).size).toBe(1);
  });

  it("captures tool lifecycle start and normalized failure with deterministic idempotency", async () => {
    const actorId = `a1-lifecycle-failure-${Date.now()}`;
    const failureInput = {
      tenantId: "t1",
      actorId,
      query: "capture lifecycle failure",
      scope: { channels: [] },
      limit: 3
    };

    const registry = buildDefaultRegistry({ ...claims, sub: actorId });
    registry["brain_search"] = async () => {
      throw new Error("kaboom");
    };

    await expect(
      call({ tool: "brain_search", input: failureInput }, { ...claims, sub: actorId }, registry)
    ).rejects.toMatchObject({ code: "TEMPORARY_UNAVAILABLE", message: "Tool failed to complete" });

    await expect(
      call({ tool: "brain_search", input: failureInput }, { ...claims, sub: actorId }, registry)
    ).rejects.toMatchObject({ code: "TEMPORARY_UNAVAILABLE", message: "Tool failed to complete" });

    const lifecycleRows = await prisma.eventLog.findMany({
      where: { tenantId: "t1", sourceRef: "tool://brain_search", actorId },
      orderBy: { createdAt: "asc" },
      select: { eventType: true, payloadJson: true, idempotencyKey: true }
    });

    const startRows = lifecycleRows.filter((row) => row.eventType === "tool_call.start");
    const failureRows = lifecycleRows.filter((row) => row.eventType === "tool_call.failure");

    expect(startRows).toHaveLength(2);
    expect(failureRows).toHaveLength(2);
    expect(new Set(lifecycleRows.map((row) => row.idempotencyKey)).size).toBe(4);

    const failurePayload = failureRows[0]?.payloadJson as Record<string, unknown> | null;
    expect(failurePayload?.tenantId).toBe("t1");
    expect(failurePayload?.actorId).toBe(actorId);
    expect(failurePayload?.tool).toBe("brain_search");
    expect(failurePayload?.error).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      message: "Tool failed to complete"
    });
    expect(typeof failurePayload?.startedAt).toBe("string");
    expect(typeof failurePayload?.finishedAt).toBe("string");
    expect(typeof failurePayload?.latencyMs).toBe("number");
    expect(startRows[0]?.idempotencyKey).toContain("tool_call.start");
    expect(failureRows[0]?.idempotencyKey).toContain("tool_call.failure");
  });

  it("returns placeholder payloads for V2 tools", async () => {
    const sharedScope = {
      scopeType: "org",
      scopeId: "team-1",
      projectId: "proj-1"
    } as const;

    const seededEvent = await call({
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: sharedScope,
          eventType: "task.updated",
          payload: {
            id: `task-seed-${Date.now()}`,
            title: "Prepare handoff summary",
            status: "open",
            assigneeId: "a1"
          },
          provenance: {
            idempotencyKey: `seed-${Date.now()}`
          }
        }
      });
    expect((seededEvent.output as { accepted: boolean }).accepted).toBe(true);

    const resume = await call({
        tool: "brain_resume_state",
        input: { tenantId: "t1", actorId: "a1", scope: sharedScope, profile: "deep" }
      }, claims);
    const resumeOutput = resume.output as { stateVersion: string; summary: string; openCommitments: unknown[]; conventions: unknown[]; gaps: string[] };
    expect(resumeOutput.stateVersion).toBeDefined();
    expect(resumeOutput.summary).toBeDefined();
    expect(Array.isArray(resumeOutput.openCommitments)).toBe(true);
    expect(Array.isArray(resumeOutput.conventions)).toBe(true);
    expect(Array.isArray(resumeOutput.gaps)).toBe(true);

    const handoff = await call({
        tool: "brain_handoff_state",
        input: { tenantId: "t1", actorId: "a1", targetActorId: "a2", scope: sharedScope }
      }, claims);
    const handoffOutput = handoff.output as { handoffVersion: string; summary: string; openCommitments: unknown[]; keyFacts: unknown[]; gaps: string[] };
    expect(handoffOutput.handoffVersion).toBeDefined();
    expect(handoffOutput.summary).toContain("a2");
    expect(Array.isArray(handoffOutput.openCommitments)).toBe(true);
    expect(Array.isArray(handoffOutput.keyFacts)).toBe(true);
    expect(Array.isArray(handoffOutput.gaps)).toBe(true);

    const diff = await call({
        tool: "brain_state_diff",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: sharedScope,
          fromVersion: "none",
          toVersion: "latest"
        }
      }, claims);
    expect(Array.isArray((diff.output as { changes: unknown[] }).changes)).toBe(true);

    const trace = await call({
        tool: "brain_evidence_trace",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: sharedScope,
          traceId: "trace-1"
        }
      }, claims);
    expect(Array.isArray((trace.output as { links: unknown[] }).links)).toBe(true);

    const capture = await call({
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: sharedScope,
          eventType: "task.progress",
          payload: { foo: "bar" },
          provenance: {
            idempotencyKey: `capture-${Date.now()}`,
            evidenceLinks: [{ linkType: "citation", targetRef: "fact://seed" }]
          }
        }
      }, claims);
    const captureOutput = capture.output as { accepted: boolean; eventId: string };
    expect(captureOutput.accepted).toBe(true);
    expect(captureOutput.eventId).toContain("evt_");

    const persistedEvent = await prisma.eventLog.findFirst({ where: { tenantId: "t1", id: captureOutput.eventId }, select: { id: true } });
    expect(persistedEvent).not.toBeNull();

    const persistedLinkCount = await prisma.eventLink.count({ where: { tenantId: "t1", eventId: captureOutput.eventId } });
    expect(persistedLinkCount).toBeGreaterThanOrEqual(1);

    const conventions = await call({
        tool: "brain_get_conventions",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: sharedScope,
          category: "naming"
        }
      }, claims);
    expect(Array.isArray((conventions.output as { conventions: unknown[] }).conventions)).toBe(true);
  });

  it("enforces scope isolation for continuation retrieval", async () => {
    const scopeA = { scopeType: "org", scopeId: `team-a-${Date.now()}` } as const;
    const scopeB = { scopeType: "org", scopeId: `team-b-${Date.now()}` } as const;

    await call({
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: scopeA,
          eventType: "task.updated",
          payload: { id: `task-a-${Date.now()}`, title: "Scope A work", status: "open" },
          provenance: { idempotencyKey: `scope-a-${Date.now()}` }
        }
      }, claims);

    await call({
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope: scopeB,
          eventType: "task.updated",
          payload: { id: `task-b-${Date.now()}`, title: "Scope B work", status: "open" },
          provenance: { idempotencyKey: `scope-b-${Date.now()}` }
        }
      }, claims);

    const resumeA = await call({
        tool: "brain_resume_state",
        input: { tenantId: "t1", actorId: "a1", scope: scopeA }
      }, claims);

    const resumeB = await call({
        tool: "brain_resume_state",
        input: { tenantId: "t1", actorId: "a1", scope: scopeB }
      }, claims);

    const summaryA = (resumeA.output as { summary: string }).summary;
    const summaryB = (resumeB.output as { summary: string }).summary;
    const versionA = (resumeA.output as { stateVersion: string }).stateVersion;
    const versionB = (resumeB.output as { stateVersion: string }).stateVersion;

    expect(summaryA).toContain("Profile standard: scope org:");
    expect(summaryB).toContain("Profile standard: scope org:");
    expect(versionA).not.toBe(versionB);
  });

  it("omits archived tasks from resume and handoff open work", async () => {
    const tenantId = `archived-task-${randomUUID()}`;
    const scope = { scopeType: "org", scopeId: tenantId } as const;
    const tenantClaims = { ...claims, tenant_id: tenantId, personal_tenant_id: tenantId };
    await ensureTenant(tenantId);
    await prisma.task.createMany({ data: [
      { id: randomUUID(), tenantId, title: "Current work", status: "blocked", scopeType: "org", scopeId: tenantId },
      { id: randomUUID(), tenantId, title: "Archived work", status: "archived", scopeType: "org", scopeId: tenantId },
    ] });

    const resume = await call({ tool: "brain_resume_state", input: { tenantId, actorId: "a1", scope } }, tenantClaims);
    const handoff = await call({ tool: "brain_handoff_state", input: { tenantId, actorId: "a1", scope } }, tenantClaims);
    for (const result of [resume, handoff]) {
      const work = (result.output as { openCommitments: Array<{ title: string }> }).openCommitments;
      expect(work.map((item) => item.title)).toContain("Current work");
      expect(work.map((item) => item.title)).not.toContain("Archived work");
    }
  });

  it("does not leak keyFacts/recentDecisions across project scopes in handoff_state", async () => {
    const tenantId = `handoff-project-${Date.now()}`;
    const scope = { scopeType: "org", scopeId: tenantId, projectId: "jet-game" } as const;
    const tenantClaims = { ...claims, tenant_id: tenantId, personal_tenant_id: tenantId };

    await call({
        tool: "brain_upsert_fact",
        input: {
          id: `fact-jet-${Date.now()}`,
          tenantId,
          key: "jet-game.architecture",
          valueJson: { value: "jet scoped" },
          confidence: 0.95,
          scope
        }
      }, tenantClaims);

    await call({
        tool: "brain_upsert_fact",
        input: {
          id: `fact-other-${Date.now()}`,
          tenantId,
          key: "other-project.architecture",
          valueJson: { value: "foreign" },
          confidence: 0.95,
          scope: { ...scope, projectId: "other-project" }
        }
      },
      tenantClaims
    );

    await call({
        tool: "brain_record_decision",
        input: {
          id: `decision-jet-${Date.now()}`,
          tenantId,
          title: "Use Pixi renderer",
          rationale: "performance",
          status: "open",
          scope
        }
      }, tenantClaims);

    await call({
        tool: "brain_record_decision",
        input: {
          id: `decision-other-${Date.now()}`,
          tenantId,
          title: "Use Unreal renderer",
          rationale: "foreign project",
          status: "open",
          scope: { ...scope, projectId: "other-project" }
        }
      }, tenantClaims);

    const handoff = await call({
        tool: "brain_handoff_state",
        input: {
          tenantId,
          actorId: "a1",
          scope
        }
      }, tenantClaims);

    const output = handoff.output as {
      keyFacts: Array<{ key: string }>;
      recentDecisions: Array<{ title: string }>;
    };

    expect(output.keyFacts.some((fact) => fact.key.includes("other-project"))).toBe(false);
    expect(output.recentDecisions.some((decision) => decision.title.includes("Unreal"))).toBe(false);
  });

  it("includes recent activity for scoped facts and decisions", async () => {
    const tenantId = `handoff-activity-${Date.now()}`;
    const scope = { scopeType: "org", scopeId: tenantId, projectId: "jet-game" } as const;
    const tenantClaims = { ...claims, tenant_id: tenantId, personal_tenant_id: tenantId };

    await upsertFact({
      id: `fact-activity-${Date.now()}`,
      tenantId,
      key: "jet-game.summary",
      valueJson: { value: "summary" },
      confidence: 0.9,
      scope,
      storedBy: "a1"
    });

    await upsertDecision({
      id: `decision-activity-${Date.now()}`,
      tenantId,
      title: "Ship fallback activity",
      rationale: "continuity",
      status: "open",
      scope,
      storedBy: "a1"
    });

    const handoff = await call({
        tool: "brain_handoff_state",
        input: {
          tenantId,
          actorId: "a1",
          scope
        }
      }, tenantClaims);

    const output = handoff.output as {
      recentActivity: Array<{ eventType: string }>;
    };

    expect(output.recentActivity.length).toBeGreaterThan(0);
    expect(output.recentActivity.some((e) => e.eventType.startsWith("knowledge.fact_")
      || e.eventType.startsWith("knowledge.decision_"))).toBe(true);
  });

  it("normalizes capture_event provenance with baseline fields", async () => {
    const tenantId = `prov-${Date.now()}`;
    const tenantClaims = { ...claims, tenant_id: tenantId, personal_tenant_id: tenantId };
    const scope = { scopeType: "org", scopeId: `team-prov-${Date.now()}`, projectId: "jet-game" } as const;

    const res = await call({
        tool: "brain_capture_event",
        input: {
          tenantId,
          actorId: "a1",
          scope,
          eventType: "fact.updated",
          payload: { key: "jet-game.summary", value: "ok" },
          provenance: {}
        }
      }, tenantClaims);

    const eventId = (res.output as { eventId: string }).eventId;
    const row = await prisma.eventLog.findFirst({
      where: { tenantId, id: eventId },
      select: { provenanceJson: true }
    });

    const provenance = row?.provenanceJson as Record<string, unknown> | null;
    expect(provenance?.source).toBe("tool://brain_capture_event");
    expect(provenance?.storedBy).toBe("a1");
    expect(typeof provenance?.capturedAt).toBe("string");
  });

  it("redacts pii-like values in continuation outputs and persists policy traces", async () => {
    const scope = { scopeType: "org", scopeId: `team-redact-${Date.now()}` } as const;

    await call({
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope,
          eventType: "task.updated",
          payload: {
            id: `task-redact-${Date.now()}`,
            title: "Contact +2348012345678 or user@example.com",
            status: "open"
          },
          provenance: {
            idempotencyKey: `redact-${Date.now()}`,
            evidenceLinks: [{ linkType: "trace", targetRef: "trace://trace-redact-1" }]
          }
        }
      });

    const resume = await call({
        tool: "brain_resume_state",
        input: {
          tenantId: "t1",
          actorId: "a1",
          scope
        }
      }, claims);

    const summary = (resume.output as { summary: string }).summary;
    expect(summary).not.toContain("+2348012345678");
    expect(summary).not.toContain("user@example.com");

    const traceCount = await prisma.packetTrace.count({
      where: { tenantId: "t1", inputJson: { path: ["tool"], equals: "brain_resume_state" } }
    });
    expect(traceCount).toBeGreaterThanOrEqual(1);
  });

  it("applies retention windows for continuation profiles", async () => {
    // Use a dedicated tenant so parallel test files sharing t1 can't perturb this
    // test's event/decision/fact queries (the retention filter is per-created_at, but
    // resume_state's decision/fact fallback queries filter by tenantId only).
    const tenantId = `t-retention-${randomUUID()}`;
    const retClaims = { ...claims, tenant_id: tenantId, personal_tenant_id: tenantId };
    const scope = { scopeType: "org", scopeId: `team-retention-${randomUUID()}` } as const;

    const oldCapture = await call({
        tool: "brain_capture_event",
        input: {
          tenantId,
          actorId: "a1",
          scope,
          eventType: "task.updated",
          payload: {
            id: `task-old-${randomUUID()}`,
            title: "Old continuation event",
            status: "open"
          },
          provenance: {
            idempotencyKey: `retention-old-${randomUUID()}`
          }
        }
      }, retClaims);

    const oldEventId = (oldCapture.output as { eventId: string }).eventId;
    await prisma.$executeRaw`UPDATE event_log SET created_at = now() - interval '90 days' WHERE tenant_id = ${tenantId} AND id = ${oldEventId}`;

    const standard = await call({
        tool: "brain_resume_state",
        input: { tenantId, actorId: "a1", scope, profile: "standard" }
      }, retClaims);
    const audit = await call({
        tool: "brain_resume_state",
        input: { tenantId, actorId: "a1", scope, profile: "audit" }
      }, retClaims);

    type RecentEvent = { id: string; eventType: string; createdAt: string };
    const standardEvents = (standard.output as { recentEvents: RecentEvent[] }).recentEvents;
    const auditEvents = (audit.output as { recentEvents: RecentEvent[] }).recentEvents;

    // Standard retention is 30 days; 90-day-old event must be filtered out.
    expect(standardEvents.some((e) => e.id === oldEventId)).toBe(false);
    // Audit retention is 120 days; 90-day-old event must survive.
    expect(auditEvents.some((e) => e.id === oldEventId)).toBe(true);
  });

  it("enforces ACL and scope authorization on continuation tools", async () => {
    await ensureTenant("t1");
    const aclResumeId = `acl-resume-${Date.now()}`;
    await prisma.aclRule.upsert({
      where: { id: aclResumeId },
      create: { id: aclResumeId, tenantId: "t1", resourceType: "tool", resourceId: "brain_resume_state", subjectType: "principal", subjectId: "a1", effect: "deny" },
      update: {}
    });

    await expect(
      call({
          tool: "brain_resume_state",
          input: {
            tenantId: "t1",
            actorId: "a1",
            scope: { scopeType: "org", scopeId: "team-acl" }
          }
        }, claims)
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });

    await prisma.aclRule.deleteMany({ where: { tenantId: "t1", subjectId: "a1", resourceId: "brain_resume_state" } });

    await expect(
      call(
        {
          tool: "brain_handoff_state",
          input: {
            tenantId: "t1",
            actorId: "a1",
            targetActorId: "a2",
            scope: { scopeType: "org", scopeId: "team-acl" }
          }
        }, { ...claims, scopes: ["brain.write"] })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
  });
});
