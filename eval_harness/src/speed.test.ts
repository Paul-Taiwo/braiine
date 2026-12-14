/**
 * OneBrain retrieval speed test.
 * Run: pnpm --filter @one-brain/eval-harness test --reporter=verbose speed.bench
 */
import { beforeAll, describe, it } from "vitest";
import { dispatchToolCall } from "@one-brain/mcp-server";

let _jtiSeq = 0;
const RUNS = 10;
const tenantId = `bench-${Date.now()}`;
const projectId = `bench-proj-${Date.now()}`;
const baseClaims = {
  sub: "bench-actor", tenant_id: tenantId, personal_tenant_id: tenantId, roles: ["member"],
  scopes: ["brain.read", "brain.write"], exp: 9999999999, iat: 0, jti: "bench"
};

function freshClaims() {
  return { ...baseClaims, jti: `bench-${Date.now()}-${++_jtiSeq}` };
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
  return {
    avg,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
    p99: Math.max(...sorted.slice(Math.floor(sorted.length * 0.99))),
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

const seeds = [
  { key: "stack.frontend",  value: "React + TypeScript + Vite" },
  { key: "stack.backend",   value: "Node.js + Fastify + Prisma" },
  { key: "stack.db",        value: "PostgreSQL on RDS, Redis for cache" },
  { key: "auth.provider",   value: "Auth0, JWT 7-day lifetime" },
  { key: "deploy.infra",    value: "Fly.io for API, Vercel for frontend" },
  { key: "payments",        value: "Stripe, webhook endpoint at /hooks/stripe" },
  { key: "team.size",       value: "4 engineers, 1 PM, 1 designer" },
  { key: "sprint.current",  value: "Sprint 12 — focus: onboarding redesign" },
  { key: "perf.target",     value: "p95 < 200ms for all API endpoints" },
  { key: "oncall.rotation", value: "Paul → Kenny → Ola, 1 week rotations" },
];

beforeAll(async () => {
  for (const f of seeds) {
    await dispatchToolCall({
      tool: "brain_upsert_fact",
      input: {
        id: `bench-${f.key}`,
        tenantId, key: f.key,
        valueJson: { value: f.value },
        confidence: 0.9, storedBy: "bench-actor",
        scope: { scopeType: "individual", scopeId: "bench-actor", projectId }
      }
    }, undefined, { claims: freshClaims() });
  }
}, 30_000);

describe("speed: brain.search", () => {
  it(`runs ${RUNS}x and prints latency stats`, async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({
        tool: "brain_search",
        input: { tenantId, actorId: "bench-actor", query: "frontend stack deployment", scope: { projectId, channels: [] } }
      }, undefined, { claims: freshClaims() });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.search        avg=${s.avg}ms  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 30_000);
});

describe("speed: brain.context_packet", () => {
  it(`runs ${RUNS}x and prints latency stats`, async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({
        tool: "brain_context_packet",
        input: { tenantId, actorId: "bench-actor", task: "review sprint priorities and team setup", scope: { projectId }, budget: { maxTokens: 2000, mode: "balanced" } }
      }, undefined, { claims: freshClaims() });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.context_packet avg=${s.avg}ms  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 60_000);
});

describe("speed: brain.graph_search", () => {
  it(`runs ${RUNS}x and prints latency stats`, async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({
        tool: "brain_graph_search",
        input: { tenantId, actorId: "bench-actor", query: "authentication payments infrastructure", scope: { projectId, channels: [] }, depth: 2 }
      }, undefined, { claims: freshClaims() });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.graph_search   avg=${s.avg}ms  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 30_000);
});
