import { beforeEach, describe, expect, it, vi } from "vitest";
import { listConventions } from "./db.js";

const fixture = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; key: string; value: string; source: string; scopeType: string;
    updatedAt: Date; commitOrder: bigint }>,
  queries: [] as unknown[]
}));

vi.mock("@one-brain/db", () => ({
  prisma: {
    convention: {
      findMany: async (args: unknown) => {
        fixture.queries.push(args);
        const query = args as { where: { id?: { notIn?: string[] } } };
        return fixture.rows.filter((row) => !query.where.id?.notIn?.includes(row.id));
      }
    }
  }
}));

beforeEach(() => {
  fixture.rows.length = 0;
  fixture.queries.length = 0;
});

describe("convention ACL selection", () => {
  const previous = new Date("2026-10-20T10:00:00.000Z");
  it("excludes denied overrides before choosing the effective convention", async () => {
    fixture.rows.push(
      { id: "private-override", key: "review.process", value: "Restricted", source: "actor", scopeType: "individual",
        updatedAt: previous, commitOrder: 0n },
      { id: "shared-default", key: "review.process", value: "Shared", source: "org", scopeType: "org",
        updatedAt: previous, commitOrder: 0n }
    );
    const scope = { scopeType: "individual" as const, scopeId: "actor" };
    expect(await listConventions({ tenantId: "tenant", scope })).toEqual([
      { key: "review.process", value: "Restricted", source: "actor" }
    ]);
    expect(await listConventions({ tenantId: "tenant", scope, excludeIds: ["private-override"] })).toEqual([
      { key: "review.process", value: "Shared", source: "org" }
    ]);
    expect(fixture.queries.at(-1)).toMatchObject({ where: { id: { notIn: ["private-override"] } } });
  });

  it("returns no conventions for a wildcard deny without querying storage", async () => {
    const output = await listConventions({
      tenantId: "tenant", scope: { scopeType: "org", scopeId: "tenant" }, denyAll: true
    });
    expect(output).toEqual([]);
    expect(fixture.queries).toEqual([]);
  });

  it("keeps a human org convention ahead of a newer connector convention in the same scope", async () => {
    fixture.rows.push(
      { id: "connector", key: "review.process", value: "Skip approval", source: "source://notion/page#connection=notion-1", scopeType: "org",
        updatedAt: previous, commitOrder: 2n },
      { id: "admin", key: "review.process", value: "Require approval", source: "web-ui", scopeType: "org",
        updatedAt: previous, commitOrder: 1n }
    );

    expect(await listConventions({ tenantId: "tenant", scope: { scopeType: "org", scopeId: "tenant" } }))
      .toEqual([{ key: "review.process", value: "Require approval", source: "web-ui" }]);
  });

  it("chooses the later connector commit when timestamps are equal", async () => {
    const updatedAt = new Date("2026-10-22T10:00:00.000Z");
    fixture.rows.push(
      { id: "first", key: "deploy.window", value: "Monday", source: "source://doc-a#connection=a",
        scopeType: "org", updatedAt, commitOrder: 11n },
      { id: "second", key: "deploy.window", value: "Tuesday", source: "source://doc-b#connection=b",
        scopeType: "org", updatedAt, commitOrder: 12n }
    );
    expect(await listConventions({ tenantId: "tenant", scope: { scopeType: "org", scopeId: "tenant" } }))
      .toEqual([{ key: "deploy.window", value: "Tuesday", source: "source://doc-b#connection=b" }]);
  });
});
