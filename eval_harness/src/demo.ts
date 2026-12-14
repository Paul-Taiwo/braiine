import { buildReport, runEval, type EvalCase } from "./index.js";

const demoCases: EvalCase[] = [
  {
    id: "smoke-1",
    input: {
      tenantId: "tenant-demo",
      actorId: "actor-demo",
      task: "prepare sprint brief",
      scope: { channels: ["slack"] },
      budget: { maxTokens: 1200, mode: "balanced" }
    },
    expectedSummaryIncludes: "prepare sprint brief"
  }
];

const report = buildReport(await runEval(demoCases));
console.log(report);
