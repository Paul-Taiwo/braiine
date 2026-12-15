import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dispatchToolCall } from "./fixture-dispatch.js";
import { insertMemoryEvent, prisma } from "@one-brain/ingest-service";

type TaskRow = { id: string; title: string; status: string };
type StateOutput = {
  openCommitments: TaskRow[];
  recentEvents?: Array<{ id: string }>;
  recentActivity?: Array<{ id: string }>;
  eventId?: string;
};

describe.skipIf(!process.env.DATABASE_URL)("continuation task isolation", () => {
  it("does not include the source actor's private records in a handoff addressed to someone else", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `tenant-target-${suffix}`;
    const sourceActor = `source-${suffix}`;
    const targetActor = `target-${suffix}`;
    const projectId = `project-${suffix}`;
    const orgScope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const privateScope = { scopeType: "individual" as const, scopeId: sourceActor, projectId };
    let sequence = 0;
    const call = async (tool: string, input: unknown, actorId: string) => {
      const now = Math.floor(Date.now() / 1000);
      const result = await dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `target-handoff-${suffix}-${++sequence}`
        }
      });
      return result.output as {
        keyFacts: Array<{ id: string }>;
        recentDecisions: Array<{ id: string }>;
        evidenceRefs: string[];
        brief: string;
        gaps: string[];
        continuationGuidance: string;
        conventions: Array<{ key: string; value: string; source: string }>;
      };
    };
    const privateFactId = `private-fact-${suffix}`;
    const privateDecisionId = `private-decision-${suffix}`;
    const sharedFactId = `shared-fact-${suffix}`;
    const sharedDecisionId = `shared-decision-${suffix}`;
    const restrictedFactId = `restricted-fact-${suffix}`;
    const restrictedDecisionId = `restricted-decision-${suffix}`;
    const sharedConventionId = `shared-convention-${suffix}`;
    const restrictedConventionId = `restricted-convention-${suffix}`;
    await prisma.$transaction(async (tx) => {
      await tx.tenant.create({ data: { id: tenantId, name: "Target handoff fixture" } });
      await tx.user.create({ data: { id: targetActor, email: `${targetActor}@test.local` } });
      await tx.userTenantMembership.create({
        data: { userId: targetActor, tenantId, role: "member" }
      });
      await tx.fact.createMany({ data: [
        { id: privateFactId, tenantId, projectId, scopeType: "individual", scopeId: sourceActor,
          key: `source.${suffix}.note`, valueJson: { value: "source-only-note" }, confidence: 0.99,
          storedBy: sourceActor },
        { id: sharedFactId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: `shared.${suffix}.provider`, valueJson: { value: "current provider" }, confidence: 0.99,
          storedBy: sourceActor },
        { id: restrictedFactId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: `restricted.${suffix}.note`, valueJson: { value: "target-denied-note" }, confidence: 0.99,
          storedBy: sourceActor }
      ] });
      await tx.decision.createMany({ data: [
        { id: privateDecisionId, tenantId, projectId, scopeType: "individual", scopeId: sourceActor,
          title: "Source-only decision", rationale: "Private rationale", status: "accepted",
          storedBy: sourceActor },
        { id: sharedDecisionId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Shared decision", rationale: "Shared rationale", status: "accepted",
          storedBy: sourceActor },
        { id: restrictedDecisionId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Restricted decision", rationale: "Target-denied rationale", status: "accepted",
          storedBy: sourceActor }
      ] });
      await tx.convention.createMany({ data: [
        { id: sharedConventionId, tenantId, scopeType: "org", scopeId: tenantId,
          key: `shared.${suffix}.process`, value: "shared-convention-value", source: "fixture" },
        { id: restrictedConventionId, tenantId, scopeType: "org", scopeId: tenantId,
          key: `restricted.${suffix}.process`, value: "target-denied-convention", source: "fixture" }
      ] });
      await tx.aclRule.createMany({ data: [
        { id: `acl-fact-${suffix}`, tenantId, resourceType: "fact", resourceId: restrictedFactId,
          subjectType: "principal", subjectId: targetActor, effect: "deny" },
        { id: `acl-decision-${suffix}`, tenantId, resourceType: "decision", resourceId: restrictedDecisionId,
          subjectType: "principal", subjectId: targetActor, effect: "deny" },
        { id: `acl-convention-${suffix}`, tenantId, resourceType: "convention", resourceId: restrictedConventionId,
          subjectType: "principal", subjectId: targetActor, effect: "deny" }
      ] });
    }, { maxWait: 60_000, timeout: 60_000 });

    const forSelf = await call("brain_handoff_state", {
      tenantId, scope: orgScope, targetActorId: sourceActor, profile: "handoff"
    }, sourceActor);
    expect(forSelf.keyFacts.map((fact) => fact.id)).toContain(privateFactId);
    expect(forSelf.recentDecisions.map((decision) => decision.id)).toContain(privateDecisionId);
    expect(forSelf.keyFacts.map((fact) => fact.id)).toContain(restrictedFactId);
    expect(forSelf.recentDecisions.map((decision) => decision.id)).toContain(restrictedDecisionId);
    expect(forSelf.conventions.map((convention) => convention.value)).toContain("target-denied-convention");

    const forTarget = await call("brain_handoff_state", {
      tenantId, scope: orgScope, targetActorId: targetActor, profile: "handoff"
    }, sourceActor);
    expect(forTarget.keyFacts.map((fact) => fact.id)).toContain(sharedFactId);
    expect(forTarget.recentDecisions.map((decision) => decision.id)).toContain(sharedDecisionId);
    expect(forTarget.keyFacts.map((fact) => fact.id)).not.toContain(privateFactId);
    expect(forTarget.recentDecisions.map((decision) => decision.id)).not.toContain(privateDecisionId);
    expect(forTarget.keyFacts.map((fact) => fact.id)).not.toContain(restrictedFactId);
    expect(forTarget.recentDecisions.map((decision) => decision.id)).not.toContain(restrictedDecisionId);
    expect(forTarget.conventions.map((convention) => convention.value)).toContain("shared-convention-value");
    expect(forTarget.conventions.map((convention) => convention.value)).not.toContain("target-denied-convention");
    expect(forTarget.evidenceRefs).not.toContain(`fact://${privateFactId}`);
    expect(forTarget.evidenceRefs).not.toContain(`decision://${privateDecisionId}`);
    expect(forTarget.evidenceRefs).not.toContain(`fact://${restrictedFactId}`);
    expect(forTarget.evidenceRefs).not.toContain(`decision://${restrictedDecisionId}`);
    expect(forTarget.brief).not.toContain("source-only-note");
    expect(forTarget.brief).not.toContain("Private rationale");
    expect(forTarget.brief).not.toContain("target-denied-note");
    expect(forTarget.brief).not.toContain("Target-denied rationale");
    expect(JSON.stringify(forTarget)).not.toContain("target-denied-convention");
    expect(forTarget.gaps).toEqual(expect.arrayContaining([
      expect.stringContaining("omitted by access rules")
    ]));
    expect(forTarget.continuationGuidance).toContain("own brain.read credential");

    const now = Math.floor(Date.now() / 1000);
    await expect(dispatchToolCall({ tool: "brain_handoff_state", input: {
      tenantId, scope: orgScope, profile: "handoff"
    } }, undefined, { claims: {
      sub: targetActor, tenant_id: tenantId, roles: ["member"], scopes: ["brain.write"],
      iat: now, exp: now + 3600, jti: `target-write-only-${suffix}`
    } })).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });

    const recipientRead = await dispatchToolCall({ tool: "brain_handoff_state", input: {
      tenantId, scope: orgScope, profile: "handoff"
    } }, undefined, { claims: {
      sub: targetActor, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: `target-read-only-${suffix}`
    } });
    const recipientOutput = recipientRead.output as {
      keyFacts: Array<{ id: string }>;
      recentDecisions: Array<{ id: string }>;
      evidenceRefs: string[];
      brief: string;
    };
    expect(recipientOutput.keyFacts.map((fact) => fact.id)).toContain(sharedFactId);
    expect(recipientOutput.recentDecisions.map((decision) => decision.id)).toContain(sharedDecisionId);
    expect(JSON.stringify(recipientOutput)).not.toContain("source-only-note");
    expect(JSON.stringify(recipientOutput)).not.toContain("target-denied-note");
    expect(recipientOutput.evidenceRefs).not.toContain(`fact://${privateFactId}`);
    expect(recipientOutput.evidenceRefs).not.toContain(`decision://${restrictedDecisionId}`);

    await expect(call("brain_handoff_state", {
      tenantId, scope: privateScope, targetActorId: targetActor, profile: "handoff"
    }, sourceActor)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    await prisma.userTenantMembership.delete({
      where: { userId_tenantId: { userId: targetActor, tenantId } }
    });
    await expect(call("brain_handoff_state", {
      tenantId, scope: orgScope, targetActorId: targetActor, profile: "handoff"
    }, sourceActor)).rejects.toMatchObject({ code: "POLICY_DENIED" });
  }, 180_000);

  it("backfills all handoff lists after target-denied rows exceed their limits", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `tenant-acl-backfill-${suffix}`;
    const sourceActor = `source-${suffix}`;
    const targetActor = `target-${suffix}`;
    const projectId = `project-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const recent = new Date();
    const older = new Date(recent.getTime() - 60 * 60 * 1000);
    const deniedTasks = Array.from({ length: 21 }, (_, index) => `task-denied-${index}-${suffix}`);
    const deniedEvents = Array.from({ length: 11 }, (_, index) => `event-denied-${index}-${suffix}`);
    const deniedDecisions = Array.from({ length: 11 }, (_, index) => `decision-denied-${index}-${suffix}`);
    const deniedFacts = Array.from({ length: 16 }, (_, index) => `fact-denied-${index}-${suffix}`);
    const allowed = {
      task: `task-allowed-${suffix}`,
      event: `event-allowed-${suffix}`,
      decision: `decision-allowed-${suffix}`,
      fact: `fact-allowed-${suffix}`
    };

    await prisma.tenant.create({ data: { id: tenantId, name: "ACL backfill fixture" } });
    await prisma.user.create({ data: { id: targetActor, email: `${targetActor}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId: targetActor, tenantId, role: "member" } });
    await prisma.task.createMany({ data: [
      ...deniedTasks.map((id) => ({ id, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Denied task", status: "open", updatedAt: recent })),
      { id: allowed.task, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Allowed task", status: "open", updatedAt: older }
    ] });
    await prisma.eventLog.createMany({ data: [
      ...deniedEvents.map((id) => ({ id, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        eventType: "task.updated", actorId: sourceActor, idempotencyKey: id, createdAt: recent })),
      { id: allowed.event, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        eventType: "task.updated", actorId: sourceActor, idempotencyKey: allowed.event, createdAt: older }
    ] });
    await prisma.decision.createMany({ data: [
      ...deniedDecisions.map((id) => ({ id, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Denied decision", rationale: "Restricted", status: "accepted", createdAt: recent })),
      { id: allowed.decision, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Allowed decision", rationale: "Shared", status: "accepted", createdAt: older }
    ] });
    await prisma.fact.createMany({ data: [
      ...deniedFacts.map((id) => ({ id, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        key: id, valueJson: { value: "Restricted" }, confidence: 0.99, storedBy: sourceActor })),
      { id: allowed.fact, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        key: `allowed.${suffix}`, valueJson: { value: "Shared" }, confidence: 0.8, storedBy: sourceActor }
    ] });
    const deniedIds = [
      ...deniedTasks.map((resourceId, index) => ({ resourceType: "task", resourceId, index })),
      ...deniedEvents.map((resourceId, index) => ({ resourceType: "event", resourceId, index })),
      ...deniedDecisions.map((resourceId, index) => ({ resourceType: "decision", resourceId, index })),
      ...deniedFacts.map((resourceId, index) => ({ resourceType: "fact", resourceId, index }))
    ];
    await prisma.aclRule.createMany({ data: deniedIds.map(({ resourceType, resourceId, index }) => ({
      id: `acl-${resourceType}-${index}-${suffix}`, tenantId, resourceType, resourceId,
      subjectType: "principal", subjectId: targetActor, effect: "deny"
    })) });

    const now = Math.floor(Date.now() / 1000);
    const result = await dispatchToolCall({ tool: "brain_handoff_state", input: {
      tenantId, scope, targetActorId: targetActor, profile: "handoff"
    } }, undefined, { claims: {
      sub: sourceActor, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: `acl-backfill-${suffix}`
    } });
    const output = result.output as {
      openCommitments: Array<{ id: string }>;
      recentActivity: Array<{ id: string }>;
      recentDecisions: Array<{ id: string }>;
      keyFacts: Array<{ id: string }>;
      evidenceRefs: string[];
      gaps: string[];
    };
    expect(output.openCommitments.map((row) => row.id)).toEqual([allowed.task]);
    expect(output.recentActivity.map((row) => row.id)).toEqual([allowed.event]);
    expect(output.recentDecisions.map((row) => row.id)).toEqual([allowed.decision]);
    expect(output.keyFacts.map((row) => row.id)).toEqual([allowed.fact]);
    expect(output.evidenceRefs).toEqual([
      `task://${allowed.task}`, `decision://${allowed.decision}`, `fact://${allowed.fact}`
    ]);
    expect(output.gaps).toEqual(expect.arrayContaining([expect.stringContaining("omitted by access rules")]));
  }, 180_000);

  it("carries a scoped memory event to its actor without exposing it to another actor", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-memory-handoff-${suffix}`;
    const actorId = `actor-a-${suffix}`;
    const otherActorId = `actor-b-${suffix}`;
    const projectId = `project-${suffix}`;
    const factId = `fact-${suffix}`;
    const factKey = `deployment.${suffix}.region`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: actorId, email: `${actorId}@eval.local` },
      { id: otherActorId, email: `${otherActorId}@eval.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: actorId, role: "owner" },
      { tenantId, userId: otherActorId, role: "owner" }
    ] });
    await insertMemoryEvent({
      id: `evt-${suffix}`, tenantId, eventType: "fact.created", actorId,
      scope: { scopeType: "individual", scopeId: actorId, projectId },
      payloadJson: { id: factId, key: factKey, valueJson: { value: "eu-west-1" } },
      idempotencyKey: `idem-${suffix}`
    });
    const handoff = async (reader: string, scope: { scopeType: "individual" | "org"; scopeId: string; projectId: string }) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({
        tool: "brain_handoff_state",
        input: { tenantId, actorId: reader, targetActorId: reader, scope, profile: "handoff" }
      }, undefined, {
        claims: {
          sub: reader, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `memory-handoff-${reader}`
        }
      });
    };
    const owner = await handoff(actorId, { scopeType: "individual", scopeId: actorId, projectId });
    const other = await handoff(otherActorId, { scopeType: "org", scopeId: tenantId, projectId });
    expect((owner.output as { keyFacts: Array<{ id: string }> }).keyFacts.map((fact) => fact.id)).toContain(factId);
    expect((other.output as { keyFacts: Array<{ id: string }> }).keyFacts.map((fact) => fact.id)).not.toContain(factId);
  }, 30_000);

  it("keeps project tasks separate and carries blocked but not completed work", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-task-isolation-${suffix}`;
    const orgId = tenantId;
    const actorA = `source-${suffix}`;
    const actorB = `receiver-${suffix}`;
    const scopeA = { scopeType: "org" as const, scopeId: orgId, projectId: `project-a-${suffix}` };
    const scopeB = { scopeType: "org" as const, scopeId: orgId, projectId: `project-b-${suffix}` };
    let callNumber = 0;
    const call = async (tool: string, input: unknown, actorId: string) => {
      const now = Math.floor(Date.now() / 1000);
      const response = await dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId,
          tenant_id: tenantId,
          roles: ["owner"],
          scopes: ["brain.read", "brain.write"],
          iat: now,
          exp: now + 3600,
          jti: `isolation-${suffix}-${++callNumber}`
        }
      });
      return response.output as StateOutput;
    };

    const taskA = `task-a-${suffix}`;
    const taskB = `task-b-${suffix}`;
    await call("brain_record_task", {
      tenantId, scope: scopeA, id: taskA, title: "Finish A", status: "open"
    }, actorA);
    await call("brain_record_task", {
      tenantId, scope: scopeB, id: taskB, title: "Finish B", status: "open"
    }, actorA);
    const unrelatedEvent = await call("brain_capture_event", {
      tenantId, actorId: actorA, scope: scopeB,
      eventType: "project_b.private_progress", payload: { note: "project B only" }
    }, actorA);

    const inputA = { tenantId, actorId: actorB, scope: scopeA, profile: "deep" };
    const resumeA = await call("brain_resume_state", inputA, actorB);
    const handoffA = await call("brain_handoff_state", {
      ...inputA, profile: "handoff", targetActorId: actorB
    }, actorB);
    expect(resumeA.openCommitments.map((task) => task.id)).toEqual([taskA]);
    expect(handoffA.openCommitments.map((task) => task.id)).toEqual([taskA]);
    expect(resumeA.recentEvents?.map((event) => event.id)).not.toContain(unrelatedEvent.eventId);
    expect(handoffA.recentActivity?.map((event) => event.id)).not.toContain(unrelatedEvent.eventId);

    await call("brain_record_task", {
      tenantId, scope: scopeA, id: taskA, title: "Finish A", status: "done", expectedRevision: 1
    }, actorA);
    const blockedTask = `blocked-${suffix}`;
    await call("brain_record_task", {
      tenantId, scope: scopeA, id: blockedTask, title: "Unblock A", status: "blocked"
    }, actorA);

    const afterCompletion = await call("brain_resume_state", inputA, actorB);
    expect(afterCompletion.openCommitments).toEqual([
      expect.objectContaining({ id: blockedTask, title: "Unblock A", status: "blocked" })
    ]);

    await call("brain_record_task", {
      tenantId, scope: scopeA, id: blockedTask, title: "Unblock A", status: "open", expectedRevision: 1
    }, actorA);
    const afterUnblock = await call("brain_resume_state", inputA, actorB);
    const handoffAfterUnblock = await call("brain_handoff_state", {
      ...inputA, profile: "handoff", targetActorId: actorB
    }, actorB);
    expect(afterUnblock.openCommitments).toEqual([
      expect.objectContaining({ id: blockedTask, status: "open", revision: 2 })
    ]);
    expect(handoffAfterUnblock.openCommitments).toEqual([
      expect.objectContaining({ id: blockedTask, status: "open", revision: 2 })
    ]);
  }, 30_000);

  it("does not surface another tenant's facts or decisions under a reused project ID", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-scope-${suffix}`;
    const receiverTenantId = `tenant-receiver-${suffix}`;
    const sourceActor = `source-${suffix}`;
    const receiverActor = `receiver-${suffix}`;
    const projectId = `project-${suffix}`;
    const sourceScope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    const receiverScope = { scopeType: "org" as const, scopeId: receiverTenantId, projectId };
    let sequence = 0;
    const call = async (tool: string, input: unknown, actorId: string) => {
      const now = Math.floor(Date.now() / 1000);
      const requestTenantId = (input as { tenantId: string }).tenantId;
      return dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId, tenant_id: requestTenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `cross-scope-${suffix}-${++sequence}`
        }
      });
    };
    const factId = `fact-${suffix}`;
    const decisionId = `decision-${suffix}`;
    await call("brain_upsert_fact", {
      tenantId, scope: sourceScope, id: factId, key: `org-a.${suffix}.provider`,
      valueJson: { value: "source-org-only" }, confidence: 0.99
    }, sourceActor);
    await call("brain_record_decision", {
      tenantId, scope: sourceScope, id: decisionId, title: "Source org decision",
      rationale: "Source org only", status: "accepted"
    }, sourceActor);

    const sourceResponse = await call("brain_handoff_state", {
      tenantId, actorId: sourceActor, targetActorId: sourceActor,
      scope: sourceScope, profile: "deep"
    }, sourceActor);
    const sourceOutput = sourceResponse.output as {
      keyFacts: Array<{ id: string }>;
      recentDecisions: Array<{ id: string }>;
    };
    expect(sourceOutput.keyFacts.map((fact) => fact.id)).toContain(factId);
    expect(sourceOutput.recentDecisions.map((decision) => decision.id)).toContain(decisionId);

    await prisma.tenant.create({ data: { id: receiverTenantId, name: "Receiver tenant" } });
    await prisma.user.create({ data: { id: receiverActor, email: `${receiverActor}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId: receiverTenantId, userId: receiverActor, role: "owner" } });

    const response = await call("brain_handoff_state", {
      tenantId: receiverTenantId, actorId: receiverActor, targetActorId: receiverActor,
      scope: receiverScope, profile: "deep"
    }, receiverActor);
    const output = response.output as {
      keyFacts: Array<{ id: string }>;
      recentDecisions: Array<{ id: string }>;
    };
    expect(output.keyFacts.map((fact) => fact.id)).not.toContain(factId);
    expect(output.recentDecisions.map((decision) => decision.id)).not.toContain(decisionId);
    const resumeResponse = await call("brain_resume_state", {
      tenantId: receiverTenantId, actorId: receiverActor, scope: receiverScope, profile: "deep"
    }, receiverActor);
    const resumeOutput = resumeResponse.output as { summary: string };
    expect(resumeOutput.summary).toContain("0 decisions, 0 facts");
  }, 30_000);

  it("preserves the status of a replaced decision in the next handoff", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-decision-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
    let sequence = 0;
    const call = async (tool: string, input: unknown) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `decision-${suffix}-${++sequence}`
        }
      });
    };
    const oldId = `old-${suffix}`;
    const newId = `new-${suffix}`;
    await call("brain_record_decision", {
      tenantId, scope, id: oldId, title: "Use redirect state", rationale: "Initial approach", status: "accepted"
    });
    await call("brain_record_decision", {
      tenantId, scope, id: oldId, title: "Use redirect state", rationale: "Initial approach", status: "superseded", expectedRevision: 1
    });
    await call("brain_record_decision", {
      tenantId, scope, id: newId, title: "Use webhook state", rationale: "Tracks the final subscription", status: "accepted"
    });
    const response = await call("brain_handoff_state", {
      tenantId, actorId, targetActorId: actorId, scope, profile: "handoff"
    });
    const output = response.output as {
      recentDecisions: Array<{ id: string; title: string; status: string }>;
    };
    expect(output.recentDecisions[0]).toEqual(expect.objectContaining({
      id: newId, title: "Use webhook state", status: "accepted"
    }));
    expect(output.recentDecisions).toContainEqual(expect.objectContaining({
      id: oldId, title: "Use redirect state", status: "superseded"
    }));

    await call("brain_record_decision", {
      tenantId, scope, id: newId, title: "Use webhook state",
      rationale: "Webhook evidence was withdrawn", status: "rejected", expectedRevision: 1
    });
    const afterReversal = await call("brain_handoff_state", {
      tenantId, actorId, targetActorId: actorId, scope, profile: "handoff"
    });
    const reversed = afterReversal.output as {
      recentDecisions: Array<{ id: string; status: string }>;
      brief: string;
    };
    expect(reversed.recentDecisions).toContainEqual(expect.objectContaining({ id: newId, status: "rejected" }));
    expect(reversed.brief).toContain("Current decisions:\n- None recorded");
    expect(reversed.brief).toContain("Historical decisions (do not treat as current):");
  }, 30_000);

  it("keeps only the latest equal-confidence fact current while retaining both values in history", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-equal-fact-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
    const factKey = `deployment.${suffix}.region`;
    let sequence = 0;
    const call = async (tool: string, input: unknown) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `equal-fact-${suffix}-${++sequence}`
        }
      });
    };
    const oldId = `region-old-${suffix}`;
    const newId = `region-new-${suffix}`;
    await call("brain_upsert_fact", {
      tenantId, scope, id: oldId, key: factKey, valueJson: { value: "us-east-1" }, confidence: 0.8
    });
    await call("brain_upsert_fact", {
      tenantId, scope, id: newId, key: factKey, valueJson: { value: "eu-west-1" }, confidence: 0.8
    });
    await expect(call("brain_upsert_fact", {
      tenantId, scope, id: oldId, key: factKey, valueJson: { value: "us-east-1" }, confidence: 0.8
    })).rejects.toThrow(/fact revision is required|STALE_FACT_WRITE/);

    const handoff = await call("brain_handoff_state", {
      tenantId, actorId, targetActorId: actorId, scope, profile: "handoff"
    });
    const current = handoff.output as { keyFacts: Array<{ id: string; key: string; valueJson: { value: string } }> };
    expect(current.keyFacts.filter((fact) => fact.key === factKey)).toEqual([
      expect.objectContaining({ id: newId, valueJson: { value: "eu-west-1" } })
    ]);
    const history = await call("brain_fact_history", { tenantId, actorId, scope, factKey });
    const rows = (history.output as { history: Array<{ id: string }> }).history;
    expect(rows.map((fact) => fact.id)).toEqual([newId, oldId]);
  }, 30_000);

  it("serializes two actors writing an equal-confidence fact at the same time", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-concurrent-fact-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
    const factKey = `deployment.${suffix}.region`;
    const ids = [`east-${suffix}`, `west-${suffix}`];
    const actors = [`writer-a-${suffix}`, `writer-b-${suffix}`];
    const values = ["us-east-1", "eu-west-1"];
    const writes = await Promise.allSettled(ids.map((id, index) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({
        tool: "brain_upsert_fact",
        input: {
          tenantId, scope, id, key: factKey, valueJson: { value: values[index] }, confidence: 0.8
        }
      }, undefined, {
        claims: {
          sub: actors[index]!, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `concurrent-${suffix}-${index}`
        }
      });
    }));
    expect(writes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((result) => result.status === "rejected")).toHaveLength(1);
    const now = Math.floor(Date.now() / 1000);
    const receiver = await dispatchToolCall({
      tool: "brain_handoff_state",
      input: {
        tenantId, actorId: actors[0], targetActorId: actors[0], scope, profile: "handoff"
      }
    }, undefined, {
      claims: {
        sub: actors[0]!, tenant_id: tenantId, roles: ["owner"],
        scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
        jti: `receiver-${suffix}`
      }
    });
    const output = receiver.output as { keyFacts: Array<{ id: string; key: string }> };
    const current = output.keyFacts.filter((fact) => fact.key === factKey);
    expect(current).toHaveLength(1);
    expect(ids).toContain(current[0]?.id);
  }, 30_000);

  it("flags two current decisions with the same title but different rationales", async () => {
    const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
      "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
    const tenantId = `tenant-conflict-decision-${suffix}`;
    const actorId = `actor-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
    let sequence = 0;
    const call = async (tool: string, input: unknown) => {
      const now = Math.floor(Date.now() / 1000);
      return dispatchToolCall({ tool, input }, undefined, {
        claims: {
          sub: actorId, tenant_id: tenantId, roles: ["owner"],
          scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600,
          jti: `conflict-decision-${suffix}-${++sequence}`
        }
      });
    };
    const firstId = `first-${suffix}`;
    const secondId = `second-${suffix}`;
    for (const [id, rationale] of [
      [firstId, "Use redirect polling as source of truth"],
      [secondId, "Use subscription webhooks as source of truth"]
    ]) {
      await call("brain_record_decision", {
        tenantId, scope, id, title: "Billing source of truth", rationale, status: "accepted"
      });
    }

    const handoff = await call("brain_handoff_state", {
      tenantId, actorId, targetActorId: actorId, scope, profile: "handoff"
    });
    const output = handoff.output as {
      recentDecisions: Array<{ id: string; status: string }>;
      brief: string;
      gaps: string[];
    };
    expect(output.recentDecisions.map((decision) => decision.id).sort()).toEqual([firstId, secondId].sort());
    expect(output.brief).toContain("Potential decision conflict");
    expect(output.gaps.some((gap) => gap.includes("Billing source of truth"))).toBe(true);

    await call("brain_record_decision", {
      tenantId, scope, id: firstId, title: "Billing source of truth",
      rationale: "Use redirect polling as source of truth", status: "superseded", expectedRevision: 1
    });
    const resolved = await call("brain_handoff_state", {
      tenantId, actorId, targetActorId: actorId, scope, profile: "handoff"
    });
    const resolvedOutput = resolved.output as { brief: string; gaps: string[] };
    expect(resolvedOutput.brief).not.toContain("Potential decision conflict");
    expect(resolvedOutput.gaps.some((gap) => gap.includes("Billing source of truth"))).toBe(false);
    expect(resolvedOutput.brief).toContain(`decision://${firstId}`);
  }, 30_000);
});
