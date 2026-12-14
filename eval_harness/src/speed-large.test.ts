/**
 * OneBrain stress test — runs against pre-seeded 10k fact tenant.
 * Set STRESS_TENANT and STRESS_PROJECT env vars before running.
 */
import { describe, it } from "vitest";
import { dispatchToolCall } from "@one-brain/mcp-server";

const RUNS = 20;
const tenantId = process.env.STRESS_TENANT ?? "";
const projectId = process.env.STRESS_PROJECT ?? "";
const hasStressData = Boolean(process.env.STRESS_TENANT && process.env.STRESS_PROJECT);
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

describe.skipIf(!hasStressData)("stress 10k facts", () => {
  it("brain.search x20", async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({ tool: "brain_search", input: { tenantId, actorId: "stress-actor", query: "infrastructure deployment SLA timeout", scope: { projectId, channels: [] } } }, undefined, { claims });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.search         avg=${s.avg}ms  p50=${s.p50}ms  p75=${s.p75}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 60_000);

  it("brain.context_packet x20", async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({ tool: "brain_context_packet", input: { tenantId, actorId: "stress-actor", task: "review auth and payments reliability", scope: { projectId }, budget: { maxTokens: 2000, mode: "balanced" } } }, undefined, { claims });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.context_packet avg=${s.avg}ms  p50=${s.p50}ms  p75=${s.p75}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 60_000);

  it("brain.graph_search x20", async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await dispatchToolCall({ tool: "brain_graph_search", input: { tenantId, actorId: "stress-actor", query: "security auth payments dependency", scope: { projectId, channels: [] }, depth: 2 } }, undefined, { claims });
      times.push(Math.round(performance.now() - t0));
    }
    const s = stats(times);
    console.log(`\n  brain.graph_search   avg=${s.avg}ms  p50=${s.p50}ms  p75=${s.p75}ms  p95=${s.p95}ms  p99=${s.p99}ms  min=${s.min}ms  max=${s.max}ms`);
  }, 60_000);
});
