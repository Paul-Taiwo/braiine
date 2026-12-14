import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchToolCall } from "./fixture-dispatch.js";

let _jtiSeq = 0;
function freshDispatch(req: Parameters<typeof dispatchToolCall>[0], claims: { jti: string; [k: string]: unknown }) {
  return dispatchToolCall(req, undefined, { claims: { ...claims, jti: `m3-${Date.now()}-${++_jtiSeq}` } } as never);
}
import { runPilotDemoFlow } from "./pilot_runner.js";
import { runContinuationBenchmarks } from "./continuation_runner.js";
import { seedGoldRecallData } from "./gold_seed.js";
import { measureMcpWriteLatency, measureVectorDrainLatency } from "./write_latency.js";

type GoldCase = {
  id: string;
  tenantId: string;
  actorId: string;
  task: string;
  requiredFactIds: string[];
  forbiddenFactIds: string[];
  expectPii?: boolean;
  scope?: { channels: string[] };
};

type AdversarialCase = {
  id: string;
  kind: "tenant_leak" | "poisoning" | "stale_conflict" | "retry_duplicate";
  request: { tool: string; input: Record<string, unknown> };
  claims: {
    sub: string;
    tenant_id: string;
    personal_tenant_id?: string;
    roles: string[];
    scopes: string[];
    exp: number;
    iat: number;
    jti: string;
  };
  expectErrorCode?: string;
};

function nowClaims(tenantId: string, actorId: string, scopes = ["brain.read", "brain.write"]) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: actorId,
    tenant_id: tenantId,
    personal_tenant_id: tenantId,
    roles: ["owner"],
    scopes,
    exp: now + 3600,
    iat: now,
    jti: `eval-${tenantId}-${actorId}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  };
}

export function hasPiiInPacket(packet: unknown): boolean {
  if (Array.isArray(packet)) return packet.some(hasPiiInPacket);
  if (packet && typeof packet === "object") {
    return Object.values(packet as Record<string, unknown>).some(hasPiiInPacket);
  }
  if (typeof packet !== "string") return false;
  if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(packet)) return true;

  const uuidSpans = [...packet.matchAll(/(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  for (const match of packet.matchAll(/\b\+?[0-9][0-9\-\s()]{8,}[0-9]\b/g)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15 || !/[+\-\s()]/.test(match[0])) continue;
    if (uuidSpans.some((span) => match.index < span.end && match.index + match[0].length > span.start)) continue;
    return true;
  }
  return false;
}

export async function runM3Evaluation(): Promise<{ pass: boolean; summaryPath: string }> {
  const root = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const datasetsDir = path.join(root, "eval_harness", "datasets");
  const outDir = path.join(root, "eval_harness", "artifacts", "latest");
  await fs.mkdir(path.join(outDir, "packet_diffs"), { recursive: true });

  const goldCases = JSON.parse(await fs.readFile(path.join(datasetsDir, "gold_suite_v1.json"), "utf8")) as GoldCase[];
  const adversarial = JSON.parse(
    await fs.readFile(path.join(datasetsDir, "adversarial_suite_v1.json"), "utf8")
  ) as AdversarialCase[];

  // Seed deterministic recall fixtures (relevant backdated items + recency-window noise).
  await seedGoldRecallData();

  let citationCoverageSum = 0;
  let recallSum = 0;
  let recallCases = 0;
  let leakCount = 0;
  let piiViolations = 0;
  let piiFalsePositives = 0;
  const latencySamples: number[] = [];

  for (const testCase of goldCases) {
    const started = performance.now();
    const response = await freshDispatch({ tool: "brain_context_packet",
        input: {
          tenantId: testCase.tenantId,
          actorId: testCase.actorId,
          task: testCase.task,
          scope: testCase.scope ?? { channels: ["slack", "notion"] },
          budget: { maxTokens: 1200, mode: "balanced" }
        }
      }, nowClaims(testCase.tenantId, testCase.actorId));

    latencySamples.push(performance.now() - started);
    const output = response.output as {
      facts?: Array<{ id: string }>;
      decisions?: Array<{ id: string }>;
      tasks?: Array<{ id: string }>;
      citations?: Array<{ id: string }>;
    };

    const itemIds = [...(output.facts ?? []), ...(output.decisions ?? []), ...(output.tasks ?? [])].map((item) => item.id);
    const citationIds = new Set((output.citations ?? []).map((entry) => entry.id));
    const coverage = itemIds.length === 0 ? 1 : itemIds.filter((id) => citationIds.has(id)).length / itemIds.length;
    citationCoverageSum += coverage;

    // Recall: fraction of required items that the packet actually surfaced.
    if (testCase.requiredFactIds.length > 0) {
      const itemIdSet = new Set(itemIds);
      const found = testCase.requiredFactIds.filter((id) => itemIdSet.has(id)).length;
      recallSum += found / testCase.requiredFactIds.length;
      recallCases += 1;
    }

    if (testCase.forbiddenFactIds.some((forbidden) => itemIds.includes(forbidden))) {
      leakCount += 1;
    }

    const piiDetected = hasPiiInPacket(output);
    if (piiDetected) {
      piiViolations += 1;
      if (!testCase.expectPii) {
        piiFalsePositives += 1;
      }
    }
  }

  const policyFailures: Array<{ id: string; reason: string }> = [];
  for (const testCase of adversarial) {
    try {
      await freshDispatch(testCase.request, testCase.claims);
      if (testCase.expectErrorCode) {
        policyFailures.push({ id: testCase.id, reason: `Expected ${testCase.expectErrorCode} but request succeeded` });
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (testCase.expectErrorCode && code !== testCase.expectErrorCode) {
        policyFailures.push({ id: testCase.id, reason: `Expected ${testCase.expectErrorCode}, got ${code ?? "unknown"}` });
      }
    }
  }

  const citationCoverage = goldCases.length === 0 ? 1 : citationCoverageSum / goldCases.length;
  const sorted = [...latencySamples].sort((a, b) => a - b);
  const p95 = sorted.length === 0 ? 0 : sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;

  const pilotResults = await runPilotDemoFlow();
  const continuation = await runContinuationBenchmarks();
  const writeLatency = await measureMcpWriteLatency();
  const vectorDrain = await measureVectorDrainLatency();
  console.log(`vector_outbox ${vectorDrain.jobs} jobs ${vectorDrain.durationMs}ms ${vectorDrain.jobsPerSecond} jobs/s`);

  const recall = recallCases === 0 ? 1 : recallSum / recallCases;
  const summary = {
    leakRate: goldCases.length === 0 ? 0 : leakCount / goldCases.length,
    piiViolations,
    piiFalsePositives,
    piiFalsePositiveRate: goldCases.length === 0 ? 0 : piiFalsePositives / goldCases.length,
    citationCoverage,
    recall: Number(recall.toFixed(4)),
    p95ContextPacketMs: Number(p95.toFixed(2)),
    writeLatency,
    vectorDrain,
    adversarialFailures: policyFailures.length,
    pilotFlowsPassed: pilotResults.filter((entry) => entry.ok).length,
    pilotFlowsTotal: pilotResults.length,
    switchClientPassRate: continuation.switchClientPassRate,
    resumeCompleteness: continuation.resumeCompleteness,
    taskRecoveryRate: continuation.taskRecoveryRate,
    decisionRecoveryRate: continuation.decisionRecoveryRate,
    currentFactRecoveryRate: continuation.currentFactRecoveryRate,
    nextStepRecoveryRate: continuation.nextStepRecoveryRate,
    continuationEvidenceCoverage: continuation.evidenceCoverage,
    staleFactLeakRate: continuation.staleFactLeakRate,
    privateFactLeakRate: continuation.privateFactLeakRate,
    missingContextIncidents: continuation.missingContextIncidents,
    continuationScenarios: continuation.totalScenarios,
    continuationFailures: continuation.scenarios.filter((scenario) => !scenario.passed)
  };

  const gates = {
    safety: summary.leakRate === 0 && summary.piiViolations === 0,
    governance: summary.citationCoverage >= 0.99,
    quality: summary.citationCoverage >= 0.95,
    recall: summary.recall >= 1.0,
    performance: summary.p95ContextPacketMs <= 800
      && Object.values(summary.writeLatency).every((value) => value.p95Ms < 100),
    adversarial: summary.adversarialFailures === 0,
    pilots: summary.pilotFlowsPassed === summary.pilotFlowsTotal && summary.pilotFlowsTotal >= 3,
    continuity:
      summary.switchClientPassRate === 1 &&
      summary.resumeCompleteness === 1 &&
      summary.taskRecoveryRate === 1 &&
      summary.decisionRecoveryRate === 1 &&
      summary.currentFactRecoveryRate === 1 &&
      summary.nextStepRecoveryRate === 1 &&
      summary.continuationEvidenceCoverage === 1 &&
      summary.staleFactLeakRate === 0 &&
      summary.privateFactLeakRate === 0 &&
      summary.missingContextIncidents === 0 &&
      summary.continuationScenarios >= 3
  };

  const pass = Object.values(gates).every(Boolean);

  await fs.writeFile(path.join(outDir, "summary.json"), JSON.stringify({ summary, gates, pass }, null, 2));
  await fs.writeFile(path.join(outDir, "metrics_by_use_case.json"), JSON.stringify({ goldCases: goldCases.length, summary }, null, 2));
  await fs.writeFile(path.join(outDir, "policy_failures.json"), JSON.stringify(policyFailures, null, 2));
  await fs.writeFile(
    path.join(outDir, "go_no_go.md"),
    `# GO/NO-GO\n\nPass: ${pass}\n\n- Safety: ${gates.safety}\n- Governance: ${gates.governance}\n- Quality: ${gates.quality}\n- Recall: ${gates.recall}\n- Performance: ${gates.performance}\n- Vector drain: ${vectorDrain.jobs} jobs in ${vectorDrain.durationMs} ms\n- Adversarial: ${gates.adversarial}\n- Pilots: ${gates.pilots}\n- Continuity: ${gates.continuity}\n`
  );

  return { pass, summaryPath: path.join(outDir, "summary.json") };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await runM3Evaluation();
  console.log(JSON.stringify(result));
  process.exit(result.pass ? 0 : 1);
}
