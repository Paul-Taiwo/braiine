import { randomUUID } from "node:crypto";
import { drainVectorOutbox } from "@one-brain/continuity-writes";
import { dispatchToolCall } from "./fixture-dispatch.js";

export type WriteLatencyStats = { p50Ms: number; p95Ms: number; samplesMs: number[] };

export async function measureMcpWriteLatency(runs = 20): Promise<Record<"fact" | "decision" | "task", WriteLatencyStats>> {
  const tenantId = `write-latency-${randomUUID()}`;
  const userId = `write-latency-user-${randomUUID()}`;
  const now = Math.floor(Date.now() / 1000);
  const claims = () => ({ sub: userId, tenant_id: tenantId, personal_tenant_id: tenantId,
    roles: ["owner"], scopes: ["brain.read", "brain.write"], iat: now,
    exp: now + 3600, jti: randomUUID() });
  const scope = { scopeType: "individual" as const, scopeId: userId };
  const priorProvider = process.env.EMBEDDING_PROVIDER;
  process.env.EMBEDDING_PROVIDER = "deterministic";
  try {
    const result = {} as Record<"fact" | "decision" | "task", WriteLatencyStats>;
    for (const kind of ["fact", "decision", "task"] as const) {
      const samplesMs: number[] = [];
      for (let index = -1; index < runs; index += 1) {
        const id = `latency-${kind}-${randomUUID()}`;
        const input = kind === "fact"
          ? { id, tenantId, key: `latency.key.${id}`, valueJson: { value: "speed gate" },
            scope, operationId: randomUUID() }
          : kind === "decision"
            ? { id, tenantId, title: `Latency decision ${id}`, rationale: "speed gate",
              status: "accepted", scope, operationId: randomUUID() }
            : { id, tenantId, title: `Latency task ${id}`, status: "open",
              scope, operationId: randomUUID() };
        const tool = kind === "fact" ? "brain_upsert_fact"
          : kind === "decision" ? "brain_record_decision" : "brain_record_task";
        const started = performance.now();
        const response = await dispatchToolCall({ tool, input }, undefined, { claims: claims() });
        const elapsed = performance.now() - started;
        if (!response.output || (response.output as { ok?: boolean }).ok !== true) {
          throw new Error(`MCP ${kind} latency sample failed`);
        }
        if (index >= 0) samplesMs.push(elapsed);
      }
      const sorted = [...samplesMs].sort((a, b) => a - b);
      result[kind] = { samplesMs,
        p50Ms: Number(sorted[Math.ceil(sorted.length * 0.5) - 1]!.toFixed(2)),
        p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1]!.toFixed(2)) };
    }
    return result;
  } finally {
    if (priorProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = priorProvider;
  }
}

export async function measureVectorDrainLatency(jobs = 200): Promise<{
  jobs: number; durationMs: number; jobsPerSecond: number
}> {
  const tenantId = `vector-drain-${randomUUID()}`;
  const userId = `vector-drain-user-${randomUUID()}`;
  const now = Math.floor(Date.now() / 1000);
  const claims = () => ({ sub: userId, tenant_id: tenantId, personal_tenant_id: tenantId,
    roles: ["owner"], scopes: ["brain.read", "brain.write"], iat: now,
    exp: now + 3600, jti: randomUUID() });
  const priorProvider = process.env.EMBEDDING_PROVIDER;
  process.env.EMBEDDING_PROVIDER = "deterministic";
  try {
    for (let index = 0; index < jobs; index += 1) {
      const id = `vector-drain-task-${randomUUID()}`;
      const response = await dispatchToolCall({ tool: "brain_record_task", input: {
        id, tenantId, title: `Vector drain task ${index}`, status: "open",
        scope: { scopeType: "individual", scopeId: userId }, operationId: randomUUID()
      } }, undefined, { claims: claims() });
      if (!response.output || (response.output as { ok?: boolean }).ok !== true) {
        throw new Error(`Vector drain fixture write ${index} failed`);
      }
    }
    const started = performance.now();
    const result = await drainVectorOutbox({ tenantId, maxJobs: jobs });
    const durationMs = Number((performance.now() - started).toFixed(2));
    if (result.processed !== jobs || result.failed !== 0) {
      throw new Error(`Vector drain processed ${result.processed}/${jobs} with ${result.failed} failures`);
    }
    return { jobs, durationMs,
      jobsPerSecond: Number((jobs / (durationMs / 1_000)).toFixed(2)) };
  } finally {
    if (priorProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = priorProvider;
  }
}
