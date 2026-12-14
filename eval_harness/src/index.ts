import { dispatchToolCall } from "@one-brain/mcp-server";

export type EvalCase = {
  id: string;
  input: {
    tenantId: string;
    actorId: string;
    task: string;
    scope: { projectId?: string; channels: string[] };
    budget: { maxTokens: number; mode: "balanced" | "cheap" | "rich" };
  };
  expectedSummaryIncludes: string;
};

export type EvalResult = {
  id: string;
  passed: boolean;
  summary: string;
  packetId: string;
};

export async function runEval(cases: EvalCase[]): Promise<EvalResult[]> {
  const results: EvalResult[] = [];

  for (const testCase of cases) {
    const response = await dispatchToolCall({
      tool: "brain_context_packet",
      input: testCase.input
    }, undefined, {
      claims: {
        sub: testCase.input.actorId,
        tenant_id: testCase.input.tenantId,
        personal_tenant_id: testCase.input.tenantId,
        roles: ["member"],
        scopes: ["brain.read", "brain.write"],
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        jti: `eval-${testCase.id}-${Date.now()}`
      }
    });

    const output = response.output as { summary: string; packetId: string };
    const passed = output.summary.includes(testCase.expectedSummaryIncludes);

    results.push({
      id: testCase.id,
      passed,
      summary: output.summary,
      packetId: output.packetId
    });
  }

  return results;
}

export function buildReport(results: EvalResult[]): string {
  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  const lines = [
    `Eval report`,
    `Passed: ${passed}/${total}`,
    ...results.map((r) => `- ${r.id}: ${r.passed ? "PASS" : "FAIL"} (${r.packetId})`)
  ];
  return lines.join("\n");
}
