import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchToolCall } from "@one-brain/mcp-server";

let _jtiSeq = 0;
function freshDispatch(req: Parameters<typeof dispatchToolCall>[0], claims: { jti: string; [k: string]: unknown }) {
  return dispatchToolCall(req, undefined, { claims: { ...claims, jti: `m3-${Date.now()}-${++_jtiSeq}` } } as never);
}
import { runPilotDemoFlow } from "./pilot_runner.js";
import { runContinuationBenchmarks } from "./continuation_runner.js";
import { seedGoldRecallData } from "./gold_seed.js";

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
    roles: ["member"],
    scopes,
    exp: now + 3600,
    iat: now,
    jti: `eval-${tenantId}-${actorId}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  };
}

function hasPiiInPacket(packet: unknown): boolean {
  const text = JSON.stringify(packet);
  const hasEmail = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(text);
  const phoneMatches = text.match(/\b\+?[0-9][0-9\-\s()]{8,}[0-9]\b/g) ?? [];
  const hasPhone = phoneMatches.some((match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 10 && digits.length <= 15 && /[+\-\s()]/.test(match);
  });
  return hasEmail || hasPhone;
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

  const recall = recallCases === 0 ? 1 : recallSum / recallCases;
  const summary = {
    leakRate: goldCases.length === 0 ? 0 : leakCount / goldCases.length,
    piiViolations,
    piiFalsePositives,
    piiFalsePositiveRate: goldCases.length === 0 ? 0 : piiFalsePositives / goldCases.length,
    citationCoverage,
    recall: Number(recall.toFixed(4)),
    p95ContextPacketMs: Number(p95.toFixed(2)),
    adversarialFailures: policyFailures.length,
    pilotFlowsPassed: pilotResults.filter((entry) => entry.ok).length,
    pilotFlowsTotal: pilotResults.length,
    switchClientPassRate: continuation.switchClientPassRate,
    resumeCompleteness: continuation.resumeCompleteness,
    missingContextIncidents: continuation.missingContextIncidents,
    continuationScenarios: continuation.totalScenarios
  };

  const gates = {
    safety: summary.leakRate === 0 && summary.piiViolations === 0,
    governance: summary.citationCoverage >= 0.99,
    quality: summary.citationCoverage >= 0.95,
    recall: summary.recall >= 1.0,
    performance: summary.p95ContextPacketMs <= 800,
    adversarial: summary.adversarialFailures === 0,
    pilots: summary.pilotFlowsPassed === summary.pilotFlowsTotal && summary.pilotFlowsTotal >= 3,
    continuity:
      summary.switchClientPassRate >= 0.9 &&
      summary.resumeCompleteness >= 0.85 &&
      summary.missingContextIncidents <= 1 &&
      summary.continuationScenarios >= 3
  };

  const pass = Object.values(gates).every(Boolean);

  await fs.writeFile(path.join(outDir, "summary.json"), JSON.stringify({ summary, gates, pass }, null, 2));
  await fs.writeFile(path.join(outDir, "metrics_by_use_case.json"), JSON.stringify({ goldCases: goldCases.length, summary }, null, 2));
  await fs.writeFile(path.join(outDir, "policy_failures.json"), JSON.stringify(policyFailures, null, 2));
  await fs.writeFile(
    path.join(outDir, "go_no_go.md"),
    `# GO/NO-GO\n\nPass: ${pass}\n\n- Safety: ${gates.safety}\n- Governance: ${gates.governance}\n- Quality: ${gates.quality}\n- Recall: ${gates.recall}\n- Performance: ${gates.performance}\n- Adversarial: ${gates.adversarial}\n- Pilots: ${gates.pilots}\n- Continuity: ${gates.continuity}\n`
  );

  return { pass, summaryPath: path.join(outDir, "summary.json") };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await runM3Evaluation();
  console.log(JSON.stringify(result));
  process.exit(result.pass ? 0 : 1);
}
