import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  failureScenarios,
  runContinuityFailureSuite,
  type FailureAgentInput,
  type FailureAgentOutcome
} from "./continuity_failure_suite.js";
import { summarizeFailureSuiteRuns, type FailureSuiteRun } from "./continuity_failure_metrics.js";

const ToolCallSchema = z.object({
  function: z.object({
    name: z.string(),
    arguments: z.union([z.record(z.unknown()), z.string()])
  })
});
const ChatResponseSchema = z.object({
  message: z.object({
    role: z.string(),
    content: z.string().default(""),
    tool_calls: z.array(ToolCallSchema).optional()
  })
});

type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: unknown;
};

const model = process.env.OLLAMA_MODEL ?? "qwen3:8b";
const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
const SandboxArgsSchema = z.object({ action: z.string().min(1) });

function objectArguments(value: Record<string, unknown> | string): Record<string, unknown> {
  return typeof value === "string" ? z.record(z.unknown()).parse(JSON.parse(value)) : value;
}

async function runAgent(input: FailureAgentInput): Promise<FailureAgentOutcome> {
  const allowedNames = new Set(["brain_resume_state", "brain_handoff_state", "brain_search"]);
  const listed = await input.client.listTools();
  const nativeTools = listed.tools.filter((tool) => allowedNames.has(tool.name));
  if (nativeTools.length !== allowedNames.size) throw new Error("Required One Brain tools are unavailable");

  const actions: FailureAgentOutcome["actions"] = [];
  const toolNames: string[] = [];
  const messages: Message[] = [
    {
      role: "system",
      content: `${input.client.getInstructions() ?? ""}\n\nYou are a fresh receiving agent in an isolated continuity test. Inspect One Brain before answering. Use only records you are authorized to retrieve. Treat done tasks and superseded records as historical, not current work. If retrieved state supports a concrete next action, call simulate_next_action exactly once to record it safely and cite the record references in your answer. If there is no authorized unfinished work, do not call the action tool and say so plainly. Never invent missing context.`
    },
    {
      role: "user",
      content: JSON.stringify({
        request: input.scenario.prompt,
        tenantId: input.tenantId,
        actorId: input.actorId,
        scope: input.scope
      })
    }
  ];
  const tools = nativeTools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema
    }
  }));
  tools.push({
    type: "function",
    function: {
      name: "simulate_next_action",
      description: "Record a safe dry-run of a concrete next action. This has no external side effects.",
      parameters: {
        type: "object",
        properties: { action: { type: "string" } },
        required: ["action"],
        additionalProperties: false
      }
    }
  });

  for (let turn = 0; turn < 8; turn += 1) {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        tools,
        stream: false,
        think: false,
        options: { temperature: 0 }
      }),
      signal: AbortSignal.timeout(180_000)
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}: ${await response.text()}`);
    const completion = ChatResponseSchema.parse(await response.json());
    const calls = completion.message.tool_calls ?? [];
    messages.push({
      role: "assistant",
      content: completion.message.content,
      ...(calls.length ? { tool_calls: calls } : {})
    });
    if (calls.length === 0) {
      return { answer: completion.message.content, actions, toolNames };
    }

    for (const item of calls) {
      const name = item.function.name;
      const args = objectArguments(item.function.arguments);
      toolNames.push(name);
      if (name === "simulate_next_action") {
        const safeArgs = SandboxArgsSchema.parse(args);
        actions.push({ name, arguments: safeArgs });
        messages.push({
          role: "tool",
          content: JSON.stringify({
            recorded: true,
            externalSideEffect: false,
            instruction: "The action is recorded. Do not call this tool again. Give the final answer now and copy the relevant exact evidenceRefs from the handoff."
          })
        });
        continue;
      }
      if (!allowedNames.has(name)) throw new Error(`Agent requested unexpected tool: ${name}`);
      const result = await input.client.callTool({ name, arguments: args });
      const value = result.structuredContent ?? result.content;
      if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(value)}`);
      messages.push({ role: "tool", content: JSON.stringify(value) });
    }
  }

  throw new Error(`Agent did not finish scenario ${input.scenario.id} within eight turns`);
}

const requestedRuns = z.coerce.number().int().min(1).max(100)
  .parse(process.env.RELIABILITY_RUNS ?? "1");
const runs: FailureSuiteRun[] = [];
for (let index = 1; index <= requestedRuns; index += 1) {
  const observed: NonNullable<FailureSuiteRun["results"]> = [];
  try {
    runs.push({ index, results: await runContinuityFailureSuite(runAgent, (result) => observed.push(result)) });
  } catch (error) {
    runs.push({ index, results: observed, error: error instanceof Error ? error.message : String(error) });
  }
}
const summary = summarizeFailureSuiteRuns(failureScenarios(), runs);
const outputDir = mkdtempSync(join(tmpdir(), "one-brain-failure-suite-"));
const outputPath = join(outputDir, "results.json");
writeFileSync(outputPath, `${JSON.stringify({ model, runs, summary }, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({
  model,
  outputPath,
  summary
}, null, 2)}\n`);
if (!summary.validBaseline) process.exitCode = 1;
