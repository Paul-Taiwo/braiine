/**
 * Standalone stress runner
 * Run from repo root: DATABASE_URL=... OPENAI_API_KEY=... node --import tsx/esm eval_harness/src/speed-large-runner.ts
 */
import { dispatchToolCall } from "@one-brain/mcp-server";
import pg from "pg";

const FACT_COUNT = 10_000;
const RUNS = 20;
const tenantId = `stress-${Date.now()}`;
const projectId = `stress-proj-${Date.now()}`;
const claims = {
  sub: "stress-actor", tenant_id: tenantId, personal_tenant_id: tenantId, roles: ["member"],
  scopes: ["brain.read", "brain.write"], exp: 9999999999, iat: 0, jti: "stress"
};

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    avg: Math.round(samples.reduce((a, b) => a + b, 0) / samples.length),
    p50: sorted[Math.floor(sorted.length * 0.50)],
    p75: sorted[Math.floor(sorted.length * 0.75)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
    p99: sorted[Math.floor(sorted.length * 0.99)],
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

const domains = ["auth", "payments", "infra", "team", "sprint", "db", "api", "deploy", "security", "perf"];
const tpls = [
  (d: string, i: number) => [`${d}.config.${i}`,     `${d} config #${i} — timeout 30s, retries 3, backoff exponential`],
  (d: string, i: number) => [`${d}.owner.${i}`,      `${d} owned by team-${i % 6}, on-call week ${i % 4}`],
  (d: string, i: number) => [`${d}.sla.${i}`,        `${d} SLA: p99 < ${50 + i % 200}ms, uptime 99.9%`],
  (d: string, i: number) => [`${d}.version.${i}`,    `${d} v${1 + i % 5}.${i % 20}.${i % 10}, deploy ${i}d ago`],
  (d: string, i: number) => [`${d}.dependency.${i}`, `${d} depends on service-${i % 12}, redis-${i % 3}`],
];

async function run() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  // Ensure tenant exists
  await pool.query(`INSERT INTO tenants (id, name, plan_tier, settings, created_at, updated_at)
    VALUES ($1, 'stress-tenant', 'pro', '{}', now(), now())
    ON CONFLICT (id) DO NOTHING`, [tenantId]);

  console.log(`Seeding ${FACT_COUNT.toLocaleString()} facts...`);
  const seedStart = performance.now();
  const BATCH = 500;

  for (let b = 0; b < FACT_COUNT; b += BATCH) {
    const vals: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (let i = b; i < Math.min(b + BATCH, FACT_COUNT); i++) {
      const d = domains[i % domains.length];
      const [key, value] = tpls[i % tpls.length](d, i);
      placeholders.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},now(),now(),now())`);
      vals.push(
        `sf-${tenantId}-${i}`, tenantId, key,
        JSON.stringify({ value }), 0.7 + (i % 3) * 0.1, projectId
      );
    }
    await pool.query(
      `INSERT INTO facts (id, tenant_id, key, value_json, confidence, project_id, valid_from, created_at, updated_at)
       VALUES ${placeholders.join(",")} ON CONFLICT (id) DO NOTHING`,
      vals
    );
    process.stdout.write(`  ${Math.min(b + BATCH, FACT_COUNT).toLocaleString()}/${FACT_COUNT.toLocaleString()}\r`);
  }

  await pool.end();
  console.log(`Seed done in ${Math.round(performance.now() - seedStart)}ms\n`);

  // ── Benchmarks ─────────────────────────────────────────────────────────────
  async function bench(label: string, fn: () => Promise<void>) {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await fn();
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`  ${label.padEnd(22)} avg=${String(s.avg).padStart(4)}ms  p50=${String(s.p50).padStart(4)}ms  p75=${String(s.p75).padStart(4)}ms  p95=${String(s.p95).padStart(4)}ms  p99=${String(s.p99).padStart(4)}ms  min=${String(s.min).padStart(4)}ms  max=${String(s.max).padStart(4)}ms`);
  }

  console.log(`=== OneBrain @ ${FACT_COUNT.toLocaleString()} facts (${RUNS} runs, local Postgres) ===\n`);

  await bench("brain_search", () =>
    dispatchToolCall({ tool: "brain_search", input: { tenantId, actorId: "stress-actor", query: "infrastructure deployment SLA timeout", scope: { projectId, channels: [] } } }, undefined, { claims }).then(() => {})
  );
  await bench("brain_context_packet", () =>
    dispatchToolCall({ tool: "brain_context_packet", input: { tenantId, actorId: "stress-actor", task: "review auth and payments reliability", scope: { projectId }, budget: { maxTokens: 2000, mode: "balanced" } } }, undefined, { claims }).then(() => {})
  );
  await bench("brain_graph_search", () =>
    dispatchToolCall({ tool: "brain_graph_search", input: { tenantId, actorId: "stress-actor", query: "security auth payments dependency", scope: { projectId, channels: [] }, depth: 2 } }, undefined, { claims }).then(() => {})
  );

  console.log("\nDone.");
  process.exit(0);
}

run().catch((e) => { console.error(e); process.exit(1); });
