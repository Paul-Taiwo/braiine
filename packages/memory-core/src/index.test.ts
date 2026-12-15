import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { prisma } from "@one-brain/db";
import { SearchInputSchema } from "@one-brain/contracts";
import { deterministicEmbedding } from "@one-brain/embeddings";

const DAY_MS = 24 * 60 * 60 * 1000;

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

async function createTenant(): Promise<string> {
  const tenantId = `tenant-ranking-${randomUUID()}`;
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
  return tenantId;
}

async function createFact(tenantId: string, key: string, value: string, ageDays: number): Promise<string> {
  const id = `fact-${randomUUID()}`;
  const at = new Date(Date.now() - ageDays * DAY_MS);
  await prisma.fact.create({
    data: { id, tenantId, key, valueJson: { value }, confidence: 0.9, scopeType: "org", scopeId: tenantId, createdAt: at, updatedAt: at }
  });
  return id;
}

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, value, index) => sum + value * b[index]!, 0);
}

function unit(vector: number[]): number[] {
  const length = Math.sqrt(dot(vector, vector));
  return vector.map((value) => value / length);
}

function vectorWithSimilarity(query: string, similarity: number): number[] {
  const target = unit(deterministicEmbedding(query));
  const other = deterministicEmbedding("zebra umbrella quartz lantern");
  const overlap = dot(other, target);
  const orthogonal = unit(other.map((value, index) => value - overlap * target[index]!));
  const rest = Math.sqrt(1 - similarity * similarity);
  return target.map((value, index) => value * similarity + orthogonal[index]! * rest);
}

async function storeVector(tenantId: string, factId: string, text: string, embedding: number[]): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO vector_records (vector_id, tenant_id, source_table, source_id, chunk_text, embedding, metadata_json)
    VALUES (${randomUUID()}, ${tenantId}, 'facts', ${factId}, ${text}, ${`[${embedding.join(",")}]`}::vector, '{}'::jsonb)
  `;
}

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

describe("lexicalScore", () => {
  it("ignores common words shared by the query and the text", async () => {
    const { lexicalScore } = await import("./index.js");
    expect(lexicalScore("We do the standup and how the rota is set", "how do we handle the refunds policy")).toBe(0);
  });
});

describe("hybridRetrieve ranking", () => {
  it("ranks an older record that matches the query above a recent one that shares only common words", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = await createTenant();
    const matching = await createFact(tenantId, "billing.refunds.approval", "Refunds over 200 euros need finance approval", 180);
    await createFact(tenantId, "team.standup.time", "We do the standup at nine and how the rota is set", 0);

    const hits = await hybridRetrieve({
      tenantId, actorId: "actor-ranking", query: "how do we handle the refunds policy", scope: { channels: [] }, limit: 5
    });

    expect(hits[0]?.id).toBe(matching);
  });

  it("ranks a record that matches by meaning above a recent one that shares a single word", async () => {
    const { hybridRetrieve } = await import("./index.js");
    const tenantId = await createTenant();
    const query = "where does the backend get shipped";
    const byMeaning = await createFact(tenantId, "deploy.target", "API goes to Railway from main", 60);
    await storeVector(tenantId, byMeaning, "deploy.target: API goes to Railway from main", vectorWithSimilarity(query, 0.45));
    await createFact(tenantId, "support.backend.note", "Backend standup moved", 0);

    const hits = await hybridRetrieve({ tenantId, actorId: "actor-ranking", query, scope: { channels: [] }, limit: 5 });

    expect(hits[0]?.id).toBe(byMeaning);
  });
});
