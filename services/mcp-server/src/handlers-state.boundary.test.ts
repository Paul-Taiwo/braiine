import { describe, expect, it, vi } from "vitest";
import { HandoffStateOutputSchema, type Claims } from "@one-brain/contracts";
import { withContinuityClock } from "@one-brain/continuity-writes";
import { buildStateHandlers } from "./handlers-state.js";

const rows = vi.hoisted(() => {
  const taskRows = Array.from({ length: 21 }, (_, index) => ({
    id: `task-${index}`, title: `Task ${index}`, status: "open", revision: 1,
    assigneeId: null, dueAt: null
  }));
  const eventRows = Array.from({ length: 11 }, (_, index) => ({
    id: `event-${index}`, eventType: "task.updated", actorId: "actor-1",
    createdAt: "2026-10-13T00:00:00Z"
  }));
  const currentDecisions = Array.from({ length: 2 }, (_, index) => ({
    id: `current-${index}`, title: `Current ${index}`, rationale: "Still applies", status: "accepted", revision: 1
  }));
  const historicalDecisions = Array.from({ length: 10 }, (_, index) => ({
    id: `historical-${index}`, title: `Historical ${index}`, rationale: "No longer applies", status: "rejected", revision: 1
  }));
  const factRows = Array.from({ length: 16 }, (_, index) => ({
    id: `fact-${index}`, key: `fact.${index}`, valueJson: { value: index },
    confidence: { toNumber: () => 0.9 }, storedBy: "actor-1", revision: 1
  }));
  return { taskRows, eventRows, currentDecisions, historicalDecisions, factRows, factWhere: null as unknown };
});

vi.mock("@one-brain/ingest-service", () => ({
  listConventions: async () => [],
  prisma: {
    factPossibleDuplicate: { findMany: async () => [] },
    task: { findMany: async ({ take }: { take: number }) => rows.taskRows.slice(0, take) },
    decision: { findMany: async ({ where, take }: { where: { status: { in?: string[]; notIn?: string[] } }; take: number }) =>
      (where.status.in ? rows.historicalDecisions : rows.currentDecisions).slice(0, take) },
    fact: { findMany: async ({ take, where }: { take: number; where: unknown }) => {
      rows.factWhere = where;
      return rows.factRows.slice(0, take);
    } },
    $queryRaw: async () => rows.eventRows
  }
}));
vi.mock("./access.js", () => ({ isMemberOfTenant: async () => true }));
vi.mock("./safety.js", () => ({
  loadAclRules: async () => [],
  enforceToolAcl: () => {},
  deniedResources: () => ({ all: false, ids: [] }),
  postFilterByAcl: (_rules: unknown, _type: string, records: unknown[]) => records
}));

describe("handoff capacity reporting", () => {
  it("uses the continuity clock for fact validity", async () => {
    const claims: Claims = { sub: "actor-1", tenant_id: "tenant-1", roles: ["owner"],
      scopes: ["brain.read"], iat: 1, exp: 2, jti: "clock-test" };
    const instant = new Date("2020-01-02T03:04:05.000Z");
    await withContinuityClock(() => instant, () => buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "actor-1",
      scope: { scopeType: "org", scopeId: "tenant-1", projectId: "project-1" }, profile: "handoff"
    }));
    expect(JSON.stringify(rows.factWhere)).toContain(instant.toISOString());
  });

  it("signals each omitted type and cites only returned records", async () => {
    const claims: Claims = {
      sub: "actor-1", tenant_id: "tenant-1", roles: ["owner"], scopes: ["brain.read"],
      iat: 1, exp: 2, jti: "boundary-test"
    };
    const output = HandoffStateOutputSchema.parse(await buildStateHandlers(claims).brain_handoff_state!({
      tenantId: "tenant-1", actorId: "actor-1",
      scope: { scopeType: "org", scopeId: "tenant-1", projectId: "project-1" },
      profile: "handoff"
    }));

    expect(output.openCommitments).toHaveLength(20);
    expect(output.recentActivity).toHaveLength(10);
    expect(output.recentDecisions).toHaveLength(10);
    expect(output.recentDecisions.slice(0, 2).map((row) => row.id)).toEqual(["current-0", "current-1"]);
    expect(output.keyFacts).toHaveLength(15);
    expect(output.gaps).toEqual(expect.arrayContaining([
      expect.stringContaining("Additional open commitments"),
      expect.stringContaining("Additional recent activity"),
      expect.stringContaining("Additional decisions"),
      expect.stringContaining("Additional current facts")
    ]));
    const returnedRefs = [
      ...output.openCommitments.map((row) => row.citation),
      ...output.recentDecisions.map((row) => row.citation),
      ...output.keyFacts.map((row) => row.citation)
    ];
    expect(output.evidenceRefs).toEqual(returnedRefs);
    expect(output.evidenceRefs).not.toContain("task://task-20");
    expect(output.evidenceRefs).not.toContain("decision://historical-8");
    expect(output.evidenceRefs).not.toContain("fact://fact-15");
  });
});
