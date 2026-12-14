import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResumeStateOutputSchema, type Claims } from "@one-brain/contracts";
import { buildStateHandlers } from "./handlers-state.js";

const fixture = vi.hoisted(() => ({
  tasks: [] as Array<{ id: string; title: string; status: string; revision: number; assigneeId: string | null }>,
  events: [] as Array<{ id: string; eventType: string; createdAt: string }>,
  decisions: [] as Array<{ id: string }>,
  facts: [] as Array<{ id: string }>,
  conventions: [] as Array<{ id: string; key: string; value: string; source: string }>,
  acl: [] as Array<{ resourceType: string; resourceId: string; subjectType: string; subjectId: string; effect: "deny" }>,
  conventionQueries: [] as unknown[]
}));

function allowedById<T extends { id: string }>(rows: T[], query: { where: { id?: { in?: string[]; notIn?: string[] } }; take: number }): T[] {
  return rows.filter((row) =>
    (query.where.id?.in ? query.where.id.in.includes(row.id) : true) &&
    !query.where.id?.notIn?.includes(row.id)).slice(0, query.take);
}

vi.mock("@one-brain/ingest-service", () => ({
  listConventions: async (input: { excludeIds?: string[]; denyAll?: boolean }) => {
    fixture.conventionQueries.push(input);
    return input.denyAll ? [] : fixture.conventions
      .filter((row) => !input.excludeIds?.includes(row.id))
      .map(({ key, value, source }) => ({ key, value, source }));
  },
  prisma: {
    factPossibleDuplicate: { findMany: async () => [] },
    workingState: { findFirst: async () => ({ version: 7n, sourceEventId: "event-denied-0" }) },
    task: { findMany: async (query: Parameters<typeof allowedById>[1]) => allowedById(fixture.tasks, query) },
    decision: { findMany: async (query: Parameters<typeof allowedById>[1]) => allowedById(fixture.decisions, query) },
    fact: { findMany: async (query: Parameters<typeof allowedById>[1]) => allowedById(fixture.facts, query) },
    $queryRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      const denyIndex = values.findIndex(Array.isArray);
      const deniedIds = denyIndex >= 0 ? values[denyIndex] as string[] : [];
      const denyAll = denyIndex > 0 && values[denyIndex - 1] === true;
      const take = Number(values.at(-1));
      return denyAll ? [] : fixture.events.filter((row) => !deniedIds.includes(row.id)).slice(0, take);
    }
  }
}));
vi.mock("./safety.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./safety.js")>(),
  loadAclRules: async () => fixture.acl
}));

const claims: Claims = {
  sub: "actor-1", tenant_id: "tenant-1", roles: ["owner"], scopes: ["brain.read"],
  iat: 1, exp: 2, jti: "resume-acl-test"
};
const input = {
  tenantId: "tenant-1", actorId: "actor-1",
  scope: { scopeType: "org" as const, scopeId: "tenant-1", projectId: "project-1" },
  profile: "standard" as const
};

beforeEach(() => {
  fixture.tasks.length = 0;
  fixture.events.length = 0;
  fixture.decisions.length = 0;
  fixture.facts.length = 0;
  fixture.conventions.length = 0;
  fixture.acl.length = 0;
  fixture.conventionQueries.length = 0;
});

describe("resume state record access", () => {
  it("selects authorized records past denied prefixes before each limit", async () => {
    for (let index = 0; index < 25; index += 1) {
      const id = `task-denied-${index}`;
      fixture.tasks.push({ id, title: "Private task", status: "open", revision: 1, assigneeId: null });
      fixture.acl.push({ resourceType: "task", resourceId: id, subjectType: "principal", subjectId: "actor-1", effect: "deny" });
    }
    fixture.tasks.push({ id: "task-allowed", title: "Shared task", status: "open", revision: 1, assigneeId: null });
    for (let index = 0; index < 15; index += 1) {
      const eventId = `event-denied-${index}`;
      fixture.events.push({ id: eventId, eventType: "private.updated", createdAt: "2026-10-13T00:00:00Z" });
      fixture.acl.push({ resourceType: "event", resourceId: eventId, subjectType: "principal", subjectId: "actor-1", effect: "deny" });
    }
    fixture.events.push({ id: "event-allowed", eventType: "shared.updated", createdAt: "2026-10-13T00:00:00Z" });
    for (const resourceType of ["decision", "fact"] as const) {
      const rows = resourceType === "decision" ? fixture.decisions : fixture.facts;
      for (let index = 0; index < 25; index += 1) {
        const id = `${resourceType}-denied-${index}`;
        rows.push({ id });
        fixture.acl.push({ resourceType, resourceId: id, subjectType: "principal", subjectId: "actor-1", effect: "deny" });
      }
      rows.push({ id: `${resourceType}-allowed` });
    }
    fixture.conventions.push(
      { id: "convention-denied", key: "private.rule", value: "Secret workflow", source: "org" },
      { id: "convention-allowed", key: "shared.rule", value: "Shared workflow", source: "org" }
    );
    fixture.acl.push({ resourceType: "convention", resourceId: "convention-denied", subjectType: "principal", subjectId: "actor-1", effect: "deny" });

    const output = ResumeStateOutputSchema.parse(await buildStateHandlers(claims).brain_resume_state!(input));
    expect(output.openCommitments.map((row) => row.id)).toEqual(["task-allowed"]);
    expect(output.recentEvents.map((row) => row.id)).toEqual(["event-allowed"]);
    expect(output.conventions).toEqual([{ key: "shared.rule", value: "Shared workflow", source: "org" }]);
    expect(output.summary).toContain("1 decisions, 1 facts");
    expect(JSON.stringify(output)).not.toContain("Private task");
    expect(JSON.stringify(output)).not.toContain("Secret workflow");
    expect(JSON.stringify(output)).not.toContain("event-denied-0");
    expect(fixture.conventionQueries).toEqual([expect.objectContaining({ excludeIds: ["convention-denied"] })]);
  });

  it("does not synthesize activity from denied fact and decision IDs", async () => {
    fixture.decisions.push({ id: "decision-denied" });
    fixture.facts.push({ id: "fact-denied" });
    fixture.acl.push(
      { resourceType: "decision", resourceId: "decision-denied", subjectType: "principal", subjectId: "actor-1", effect: "deny" },
      { resourceType: "fact", resourceId: "fact-denied", subjectType: "principal", subjectId: "actor-1", effect: "deny" }
    );

    const output = ResumeStateOutputSchema.parse(await buildStateHandlers(claims).brain_resume_state!(input));
    expect(output.recentEvents).toEqual([]);
    expect(output.summary).toContain("0 decisions, 0 facts");
    expect(JSON.stringify(output)).not.toContain("decision-denied");
    expect(JSON.stringify(output)).not.toContain("fact-denied");
    expect(JSON.stringify(output)).not.toContain("event-denied-0");
  });
});
