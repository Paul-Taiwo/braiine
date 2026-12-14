import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prisma } from "@one-brain/db";
import { SearchInputSchema } from "@one-brain/contracts";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";

  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL
    }
  });
}, 90_000);

describe("SearchInputSchema scope validation", () => {
  it("accepts empty scope (broad search within tenant)", () => {
    expect(() =>
      SearchInputSchema.parse({ tenantId: "t1", actorId: "a1", query: "test", scope: { channels: [] } })
    ).not.toThrow();
  });

  it("accepts scope with projectId only", () => {
    expect(() =>
      SearchInputSchema.parse({ tenantId: "t1", actorId: "a1", query: "test", scope: { projectId: "p1", channels: [] } })
    ).not.toThrow();
  });

  it("accepts scope with channels only", () => {
    expect(() =>
      SearchInputSchema.parse({ tenantId: "t1", actorId: "a1", query: "test", scope: { channels: ["ch1"] } })
    ).not.toThrow();
  });

  it("accepts scope with both projectId and channels", () => {
    expect(() =>
      SearchInputSchema.parse({
        tenantId: "t1",
        actorId: "a1",
        query: "test",
        scope: { projectId: "p1", channels: ["ch1"] }
      })
    ).not.toThrow();
  });
});

describe("hybridRetrieve scope behavior", () => {
  it("proceeds normally with projectId only", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = `tenant-guard-proj-${Date.now()}`;
    await prisma.tenant.upsert({ where: { id: tenantId }, create: { id: tenantId, name: tenantId }, update: {} });

    await expect(
      hybridRetrieve({ tenantId, actorId: "a1", query: "test", scope: { projectId: "p1", channels: [] }, limit: 5 })
    ).resolves.toBeDefined();
  });

  it("proceeds normally with channels only", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = `tenant-guard-ch-${Date.now()}`;
    await prisma.tenant.upsert({ where: { id: tenantId }, create: { id: tenantId, name: tenantId }, update: {} });

    await expect(
      hybridRetrieve({ tenantId, actorId: "a1", query: "test", scope: { channels: ["ch1"] }, limit: 5 })
    ).resolves.toBeDefined();
  });

  it("proceeds normally with both projectId and channels", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = `tenant-guard-both-${Date.now()}`;
    await prisma.tenant.upsert({ where: { id: tenantId }, create: { id: tenantId, name: tenantId }, update: {} });

    await expect(
      hybridRetrieve({
        tenantId,
        actorId: "a1",
        query: "test",
        scope: { projectId: "p1", channels: ["ch1"] },
        limit: 5
      })
    ).resolves.toBeDefined();
  });
});

describe("memory core hybrid search", () => {
  it("returns deterministic hit shape", async () => {
    const { hybridSearch } = await import("./index.js");

    const result = await hybridSearch({
      tenantId: "tenant-x",
      actorId: "actor-y",
      query: "roadmap",
      scope: { projectId: "test-project", channels: [] },
      limit: 5
    });

    expect(result.query).toBe("roadmap");
    expect(Array.isArray(result.hits)).toBe(true);
  });

  it("prefers payload summary in timeline text", async () => {
    const { fetchTimeline } = await import("./index.js");
    const tenantId = `tenant-timeline-${Date.now()}`;

    await prisma.tenant.upsert({
      where: { id: tenantId },
      create: { id: tenantId, name: tenantId },
      update: {}
    });

    await prisma.eventLog.create({
      data: {
        id: `evt-summary-${Date.now()}`,
        tenantId,
        actorId: "actor-y",
        eventType: "auto.upsert_fact",
        sourceType: "mcp.auto",
        sourceRef: "tool://brain.upsert_fact",
        scopeType: "org",
        scopeId: "team-1",
        projectId: "jet-game",
        payloadJson: {
          summary: "upsert_fact: jet-game.summary",
          label: "jet-game.summary"
        },
        provenanceJson: { source: "test" },
        idempotencyKey: `summary-${Date.now()}`
      }
    });

    const timeline = await fetchTimeline({ tenantId, actorId: "actor-y", target: "upsert_fact", limit: 5 });
    expect(timeline.events[0]?.text).toContain("upsert_fact: jet-game.summary");
  });

  it("keeps global decisions in scoped retrieval", async () => {
    const { compileCandidateSet } = await import("./index.js");
    const tenantId = `tenant-scope-${Date.now()}`;

    await prisma.tenant.upsert({
      where: { id: tenantId },
      create: { id: tenantId, name: tenantId },
      update: {}
    });

    await prisma.decision.create({
      data: {
        id: `decision-${Date.now()}`,
        tenantId,
        title: "Use SVG renderer",
        rationale: "Declarative composition",
        status: "open"
      }
    });

    const result = await compileCandidateSet({
      tenantId,
      actorId: "actor-y",
      task: "renderer architecture",
      scope: { projectId: "jet-game", channels: [] },
      budget: { maxTokens: 2000, mode: "balanced" }
    });

    expect(result.decisions.length).toBeGreaterThan(0);
  });

  it("dedupes repeated tasks with same text across different ids", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = `tenant-dedupe-${Date.now()}`;

    await prisma.tenant.upsert({
      where: { id: tenantId },
      create: { id: tenantId, name: tenantId },
      update: {}
    });

    await Promise.all([
      prisma.task.create({ data: { id: `task-done-${Date.now()}-1`, tenantId, title: "Finalize launch", status: "done" } }),
      prisma.task.create({ data: { id: `task-done-${Date.now()}-2`, tenantId, title: "Finalize launch", status: "done" } }),
      prisma.task.create({ data: { id: `task-done-${Date.now()}-3`, tenantId, title: "Finalize launch", status: "done" } })
    ]);

    const hits = await hybridRetrieve({
      tenantId,
      actorId: "actor-y",
      query: "finalize launch",
      scope: { projectId: "test-project", channels: [] },
      limit: 20
    });

    const duplicateTasks = hits.filter((h) => h.type === "task" && h.text.toLowerCase().includes("finalize launch"));
    expect(duplicateTasks.length).toBeLessThanOrEqual(1);
  });

  it("retrieves a relevant decision that is older than the recency window (relevance slice)", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = `tenant-recall-${Date.now()}`;
    await prisma.tenant.upsert({ where: { id: tenantId }, create: { id: tenantId, name: tenantId }, update: {} });

    const old = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);
    const relevantId = `dec-old-relevant-${Date.now()}`;
    await prisma.decision.create({
      data: { id: relevantId, tenantId, title: "Escalate the renewal blocker to finance", status: "open", createdAt: old },
    });
    // Overflow the recency window (max(limit*3, 30)) with recent, unrelated decisions.
    for (let i = 0; i < 40; i++) {
      await prisma.decision.create({
        data: { id: `dec-noise-${Date.now()}-${i}`, tenantId, title: `Weekly sync agenda ${i}`, status: "open" },
      });
    }

    const hits = await hybridRetrieve({
      tenantId,
      actorId: "actor-recall",
      query: "renewal blocker",
      scope: { channels: [] },
      limit: 5,
    });

    expect(hits.some((h) => h.id === relevantId)).toBe(true);
  });
});
