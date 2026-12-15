import { beforeEach, describe, expect, it, vi } from "vitest";
import { HandoffStateOutputSchema, type Claims } from "@one-brain/contracts";
import { buildStateHandlers } from "./handlers-state.js";

const queries = vi.hoisted(() => ({
  tasks: [] as unknown[],
  taskRows: [] as Array<{ id: string; title: string; status: string; revision: number; assigneeId: string | null; dueAt: Date | null }>,
  eventRows: [] as Array<{ id: string; eventType: string; actorId: string; createdAt: string }>,
  conventionRows: [] as Array<{ id: string; key: string; value: string; source: string }>,
  conventionQueries: [] as unknown[],
  decisions: [] as unknown[],
  facts: [] as unknown[],
  decisionRows: [] as Array<{ id: string; title: string; rationale: string; status: string; revision: number }>,
  factRows: [] as Array<{ id: string; key: string; valueJson: Record<string, unknown>; confidence: { toNumber: () => number }; storedBy: string; revision: number }>,
  targetMember: true as boolean,
  targetDenied: [] as Array<{ resourceType: string; resourceId: string; subjectType: string; subjectId: string; effect: "deny" }>
}));

vi.mock("@one-brain/ingest-service", () => ({
  listConventions: async (args: unknown) => {
    queries.conventionQueries.push(args);
    const input = args as { excludeIds?: string[]; denyAll?: boolean };
    return input.denyAll ? [] : queries.conventionRows
      .filter((row) => !input.excludeIds?.includes(row.id))
      .map(({ key, value, source }) => ({ key, value, source }));
  },
  prisma: {
    factPossibleDuplicate: { findMany: async () => [] },
    task: { findMany: async (args: unknown) => {
      queries.tasks.push(args);
      const query = args as { where: { id?: { in?: string[]; notIn?: string[] } }; take: number };
      return queries.taskRows.filter((row) =>
        (query.where.id?.in ? query.where.id.in.includes(row.id) : true) &&
        !query.where.id?.notIn?.includes(row.id)).slice(0, query.take);
    } },
    decision: { findMany: async (args: unknown) => {
      queries.decisions.push(args);
      const query = args as { where: { id?: { in?: string[]; notIn?: string[] }; status: { in?: string[] } }; take: number };
      return queries.decisionRows.filter((row) =>
        (query.where.status.in ? query.where.status.in.includes(row.status) : true) &&
        (query.where.id?.in ? query.where.id.in.includes(row.id) : true) &&
        !query.where.id?.notIn?.includes(row.id)).slice(0, query.take);
    } },
    fact: { findMany: async (args: unknown) => {
      queries.facts.push(args);
      const query = args as { where: { id?: { in?: string[]; notIn?: string[] } }; take: number };
      return queries.factRows.filter((row) =>
        (query.where.id?.in ? query.where.id.in.includes(row.id) : true) &&
        !query.where.id?.notIn?.includes(row.id)).slice(0, query.take);
    } },
    $queryRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      const deniedAt = values.findIndex(Array.isArray);
      const deniedIds = deniedAt >= 0 ? values[deniedAt] as string[] : [];
      const denyAll = deniedAt > 0 && values[deniedAt - 1] === true;
      const take = Number(values.at(-1));
      return denyAll ? [] : queries.eventRows.filter((row) => !deniedIds.includes(row.id)).slice(0, take);
    }
  }
}));
vi.mock("./access.js", () => ({ isMemberOfTenant: async () => queries.targetMember }));
vi.mock("./safety.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./safety.js")>(),
  loadAclRules: async (_tenantId: string, actorClaims: Claims) =>
    actorClaims.sub === "target-actor" ? queries.targetDenied : []
}));

const claims: Claims = {
  sub: "source-actor", tenant_id: "tenant-1", roles: ["owner"], scopes: ["brain.read"],
  iat: 1, exp: 2, jti: "target-privacy-test"
};

const orgScope = { scopeType: "org" as const, scopeId: "tenant-1", projectId: "project-1" };

beforeEach(() => {
  queries.tasks.length = 0;
  queries.taskRows.length = 0;
  queries.eventRows.length = 0;
  queries.conventionRows.length = 0;
  queries.conventionQueries.length = 0;
  queries.decisions.length = 0;
  queries.facts.length = 0;
  queries.decisionRows.length = 0;
  queries.factRows.length = 0;
  queries.targetMember = true;
  queries.targetDenied.length = 0;
});

describe("source-addressed handoff privacy", () => {
  it("queries shared scope only when the target is another actor", async () => {
    await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    });

    expect(queries.tasks[0]).toMatchObject({ where: { projectId: "project-1" } });
    expect(queries.decisions[0]).toMatchObject({ where: { AND: expect.arrayContaining([
      { projectId: "project-1" }, { scopeType: "org", scopeId: "tenant-1" }
    ]) } });
    expect(queries.facts[0]).toMatchObject({ where: { AND: expect.arrayContaining([
      { projectId: "project-1" }, { scopeType: "org", scopeId: "tenant-1" }
    ]) } });
    expect(JSON.stringify(queries.decisions)).not.toContain('"scopeType":"individual"');
    expect(JSON.stringify(queries.facts)).not.toContain('"scopeType":"individual"');
  });

  it("keeps private source records eligible for a self-handoff", async () => {
    await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "source-actor",
      scope: orgScope, profile: "handoff"
    });
    expect(JSON.stringify(queries.decisions)).toContain('"scopeType":"individual"');
    expect(JSON.stringify(queries.facts)).toContain('"scopeType":"individual"');
  });

  it("rejects a cross-actor handoff from an individual scope before querying storage", async () => {
    await expect(buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: { scopeType: "individual", scopeId: "source-actor", projectId: "project-1" },
      profile: "handoff"
    })).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(queries.tasks).toHaveLength(0);
    expect(queries.decisions).toHaveLength(0);
    expect(queries.facts).toHaveLength(0);
  });

  it("omits shared records denied to the target and warns about access-filtered results", async () => {
    queries.decisionRows.push({
      id: "decision-denied", title: "Denied decision", rationale: "Restricted", status: "accepted", revision: 1
    });
    queries.factRows.push({
      id: "fact-denied", key: "restricted.fact", valueJson: { value: "restricted" },
      confidence: { toNumber: () => 0.99 }, storedBy: "source-actor", revision: 1
    });
    queries.targetDenied.push(
      { resourceType: "decision", resourceId: "decision-denied", subjectType: "principal", subjectId: "target-actor", effect: "deny" },
      { resourceType: "fact", resourceId: "fact-denied", subjectType: "principal", subjectId: "target-actor", effect: "deny" }
    );
    const output = HandoffStateOutputSchema.parse(await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    }));
    expect(output.recentDecisions).toEqual([]);
    expect(output.keyFacts).toEqual([]);
    expect(output.evidenceRefs).toEqual([]);
    expect(output.brief).not.toContain("Restricted");
    expect(output.brief).not.toContain("restricted.fact");
    expect(output.gaps).toEqual(expect.arrayContaining([
      expect.stringContaining("omitted by access rules")
    ]));
  });

  it("backfills authorized rows after ACL-denied rows exceed each handoff limit", async () => {
    for (let index = 0; index < 21; index += 1) {
      const id = `task-denied-${index}`;
      queries.taskRows.push({ id, title: id, status: "open", revision: 1, assigneeId: null, dueAt: null });
      queries.targetDenied.push({ resourceType: "task", resourceId: id, subjectType: "principal", subjectId: "target-actor", effect: "deny" });
    }
    queries.taskRows.push({ id: "task-allowed", title: "Allowed task", status: "open", revision: 1, assigneeId: null, dueAt: null });
    for (let index = 0; index < 11; index += 1) {
      const eventId = `event-denied-${index}`;
      const decisionId = `decision-denied-${index}`;
      queries.eventRows.push({ id: eventId, eventType: "task.updated", actorId: "source-actor", createdAt: "2026-10-13T00:00:00Z" });
      queries.decisionRows.push({ id: decisionId, title: decisionId, rationale: "Restricted", status: "accepted", revision: 1 });
      queries.targetDenied.push(
        { resourceType: "event", resourceId: eventId, subjectType: "principal", subjectId: "target-actor", effect: "deny" },
        { resourceType: "decision", resourceId: decisionId, subjectType: "principal", subjectId: "target-actor", effect: "deny" }
      );
    }
    queries.eventRows.push({ id: "event-allowed", eventType: "task.updated", actorId: "source-actor", createdAt: "2026-10-13T00:00:00Z" });
    queries.decisionRows.push({ id: "decision-allowed", title: "Allowed decision", rationale: "Shared", status: "accepted", revision: 1 });
    for (let index = 0; index < 16; index += 1) {
      const id = `fact-denied-${index}`;
      queries.factRows.push({ id, key: id, valueJson: { value: "Restricted" }, confidence: { toNumber: () => 0.99 }, storedBy: "source-actor", revision: 1 });
      queries.targetDenied.push({ resourceType: "fact", resourceId: id, subjectType: "principal", subjectId: "target-actor", effect: "deny" });
    }
    queries.factRows.push({ id: "fact-allowed", key: "allowed.fact", valueJson: { value: "Shared" }, confidence: { toNumber: () => 0.9 }, storedBy: "source-actor", revision: 1 });

    const output = HandoffStateOutputSchema.parse(await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    }));
    expect(output.openCommitments.map((row) => row.id)).toEqual(["task-allowed"]);
    expect(output.recentActivity.map((row) => row.id)).toEqual(["event-allowed"]);
    expect(output.recentDecisions.map((row) => row.id)).toEqual(["decision-allowed"]);
    expect(output.keyFacts.map((row) => row.id)).toEqual(["fact-allowed"]);
    expect(output.evidenceRefs).toEqual(["task://task-allowed", "decision://decision-allowed", "fact://fact-allowed"]);
    expect(output.continuationGuidance).toContain("cite each relevant task:// reference");
    expect(output.continuationGuidance).toContain("Planning a next action does not change a task's status");
    expect(output.brief).not.toContain("Restricted");
    expect(output.gaps).toEqual(expect.arrayContaining([expect.stringContaining("omitted by access rules")]));
  });

  it("does not return records when a wildcard rule denies the target every resource", async () => {
    queries.taskRows.push({ id: "task-shared", title: "Shared task", status: "open", revision: 1, assigneeId: null, dueAt: null });
    queries.eventRows.push({ id: "event-shared", eventType: "task.updated", actorId: "source-actor", createdAt: "2026-10-13T00:00:00Z" });
    queries.decisionRows.push({ id: "decision-shared", title: "Shared decision", rationale: "Shared", status: "accepted", revision: 1 });
    queries.factRows.push({ id: "fact-shared", key: "shared.fact", valueJson: { value: "Shared" }, confidence: { toNumber: () => 0.9 }, storedBy: "source-actor", revision: 1 });
    for (const resourceType of ["task", "event", "decision", "fact"]) {
      queries.targetDenied.push({ resourceType, resourceId: "*", subjectType: "principal", subjectId: "target-actor", effect: "deny" });
    }

    const output = HandoffStateOutputSchema.parse(await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    }));
    expect(output.openCommitments).toEqual([]);
    expect(output.recentActivity).toEqual([]);
    expect(output.recentDecisions).toEqual([]);
    expect(output.keyFacts).toEqual([]);
    expect(output.evidenceRefs).toEqual([]);
    expect(output.brief).not.toContain("Shared task");
    expect(output.brief).not.toContain("Shared decision");
    expect(output.brief).not.toContain("shared.fact");
  });

  it("omits target-denied conventions from a source-issued handoff", async () => {
    queries.conventionRows.push(
      { id: "convention-denied", key: "private.process", value: "Restricted workflow", source: "source" },
      { id: "convention-allowed", key: "shared.process", value: "Shared workflow", source: "source" }
    );
    queries.targetDenied.push({
      resourceType: "convention", resourceId: "convention-denied",
      subjectType: "principal", subjectId: "target-actor", effect: "deny"
    });

    const output = HandoffStateOutputSchema.parse(await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    }));
    expect(queries.conventionQueries).toEqual([expect.objectContaining({ excludeIds: ["convention-denied"], denyAll: false })]);
    expect(output.conventions).toEqual([{ key: "shared.process", value: "Shared workflow", source: "source" }]);
    expect(JSON.stringify(output)).not.toContain("Restricted workflow");
    expect(output.gaps).toEqual(expect.arrayContaining([expect.stringContaining("omitted by access rules")]));
  });

  it("rejects a target who is no longer a tenant member before reading records", async () => {
    queries.targetMember = false;
    await expect(buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    })).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(queries.tasks).toHaveLength(0);
    expect(queries.decisions).toHaveLength(0);
    expect(queries.facts).toHaveLength(0);
  });

  it("rejects a target denied the handoff tool", async () => {
    queries.targetDenied.push({
      resourceType: "tool", resourceId: "brain_handoff_state",
      subjectType: "principal", subjectId: "target-actor", effect: "deny"
    });
    await expect(buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "source-actor", targetActorId: "target-actor",
      scope: orgScope, profile: "handoff"
    })).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(queries.tasks).toHaveLength(0);
  });
});
