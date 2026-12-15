import { beforeAll, describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { insertMemoryEvent, pool } from "../../services/ingest-service/src/db.js";
import { upsertDecision, upsertFact, upsertTask } from "../../packages/continuity-writes/src/test-fixtures.js";
import { dispatchToolCall } from "../../services/mcp-server/src/index.js";
import { hybridRetrieve } from "../../packages/memory-core/src/index.js";

const tenantId = `tenant-m2-${Date.now()}`;
const actorId = "actor-m2";
const claims = {
  sub: actorId,
  tenant_id: tenantId,
  roles: ["member"],
  scopes: ["brain.read", "brain.write"],
  exp: Math.floor(Date.now() / 1000) + 3600,
  iat: Math.floor(Date.now() / 1000),
  jti: "m2-integration"
};
const vectorOnlyId = "vector-only-hit";

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1);
}

function deterministicEmbedding(text: string): number[] {
  const size = 1536;
  const vector = new Array<number>(size).fill(0);
  const tokens = tokenize(text);
  for (const token of tokens) {
    let hash = 2166136261;
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    vector[Math.abs(hash) % size] += 1;
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    return vector;
  }
  return vector.map((value) => Number((value / norm).toFixed(6)));
}

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });

  await upsertFact({
    id: "fact-m2-manual",
    tenantId,
    key: "customer.risk",
    valueJson: { value: "renewal delayed because legal review blocked" },
    confidence: 0.94,
    sourceRef: "notion://renewals/42"
  });

  await upsertDecision({
    id: "decision-m2-manual",
    tenantId,
    title: "Escalate legal blockers during renewal week",
    rationale: "Improves probability of renewal close before quarter end",
    status: "open",
    sourceRef: "slack://sales/renewal-thread"
  });

  await upsertTask({
    id: "task-m2-manual",
    tenantId,
    title: "Prepare weekly renewal blocker report",
    status: "open",
    sourceRef: "jira://renewal/blocked-report"
  });

  const vectorId = createHash("sha256").update(`events:${vectorOnlyId}`).digest("hex");
  const embedding = `[${deterministicEmbedding("renewal legal blockers escalation channel").join(",")}]`;
  await pool.query(
    `INSERT INTO vector_records (vector_id, tenant_id, source_table, source_id, chunk_text, embedding, metadata_json)
     VALUES ($1,$2,$3,$4,$5,$6::vector,$7)
     ON CONFLICT (vector_id) DO UPDATE SET
      tenant_id = EXCLUDED.tenant_id,
      source_table = EXCLUDED.source_table,
      source_id = EXCLUDED.source_id,
      chunk_text = EXCLUDED.chunk_text,
      embedding = EXCLUDED.embedding,
      metadata_json = EXCLUDED.metadata_json`,
    [
      vectorId,
      tenantId,
      "events",
      vectorOnlyId,
      "renewal legal blockers escalation channel",
      embedding,
      {
        channels: ["slack"],
        confidence: 0.9,
        sourceRef: "vector://seed",
        citation: `event://${vectorOnlyId}`,
        updatedAt: new Date().toISOString()
      }
    ]
  );
});

describe("milestone 2 retrieval + compiler integration", () => {
  it("projects incoming event into facts and vector index", async () => {
    const eventId = `evt-fact-${Date.now()}`;
    const factId = `fact-${Date.now()}`;
    await insertMemoryEvent({
      id: eventId,
      tenantId,
      eventType: "fact.created",
      actorId,
      sourceType: "notion",
      sourceRef: "notion://project/roadmap",
      payloadJson: {
        id: factId,
        key: "project.milestone",
        valueJson: { value: "retrieval + compiler shipped" },
        projectId: "project-m2",
        channels: ["notion"]
      },
      idempotencyKey: `idem-${eventId}`
    });

    const factCount = await pool.query("SELECT COUNT(*)::int AS count FROM facts WHERE tenant_id = $1 AND id = $2", [tenantId, factId]);
    const vectorCount = await pool.query(
      "SELECT COUNT(*)::int AS count FROM vector_records WHERE tenant_id = $1 AND source_table = 'facts' AND source_id = $2",
      [tenantId, factId]
    );

    expect(factCount.rows[0]?.count).toBe(1);
    expect(vectorCount.rows[0]?.count).toBe(1);
  });

  it("returns hybrid retrieval hits from structured + vector index", async () => {
    const hits = await hybridRetrieve({
      tenantId,
      actorId,
      query: "renewal legal blockers",
      scope: { channels: ["slack", "notion"] },
      limit: 20
    });

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.type === "fact")).toBe(true);
    expect(hits.some((hit) => hit.id === vectorOnlyId && hit.type === "event")).toBe(true);
  });

  it("meets citation coverage target on initial gold set", async () => {
    const goldTasks = [
      "prepare renewal blocker context",
      "summarize legal risk and actions",
      "compile weekly renewal brief"
    ];

    let totalCoverage = 0;
    for (const task of goldTasks) {
      const response = await dispatchToolCall(
        {
          tool: "brain.context_packet",
          input: {
            tenantId,
            actorId,
            task,
            scope: { channels: ["slack", "notion"] },
            budget: { maxTokens: 1200, mode: "balanced" }
          }
        },
        undefined,
        { claims }
      );

      const output = response.output as {
        facts: Array<{ id: string }>;
        decisions: Array<{ id: string }>;
        tasks: Array<{ id: string }>;
        citations: Array<{ id: string }>;
      };
      const itemIds = [...output.facts, ...output.decisions, ...output.tasks].map((item) => item.id);
      const cited = new Set(output.citations.map((citation) => citation.id));
      const covered = itemIds.filter((id) => cited.has(id)).length;
      totalCoverage += itemIds.length === 0 ? 1 : covered / itemIds.length;
    }

    const coverage = totalCoverage / goldTasks.length;
    expect(coverage).toBeGreaterThanOrEqual(0.9);
  });

  it("meets context packet p95 <= 1s in staging-like loop", async () => {
    const samples: number[] = [];

    for (let iteration = 0; iteration < 40; iteration += 1) {
      const start = performance.now();
      await dispatchToolCall(
        {
          tool: "brain.context_packet",
          input: {
            tenantId,
            actorId,
            task: "build renewal context packet",
            scope: { channels: ["slack", "notion"] },
            budget: { maxTokens: 1400, mode: "balanced" }
          }
        },
        undefined,
        { claims }
      );
      samples.push(performance.now() - start);
    }

    const sorted = [...samples].sort((left, right) => left - right);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Number.MAX_SAFE_INTEGER;
    expect(p95).toBeLessThanOrEqual(1000);
  });
});
