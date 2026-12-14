import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import {
  runOneBrainTransportCase,
  type ReceiverAgentInput,
  type ReceiverAgentOutcome
} from "./head_to_head_one_brain.js";
import type { AgentAction } from "./head_to_head.js";

const ToolCallSchema = z.object({
  function: z.object({
    name: z.string(),
    arguments: z.union([z.record(z.unknown()), z.string()])
  })
});
const ChatResponseSchema = z.object({
  model: z.string(),
  message: z.object({
    role: z.string(),
    content: z.string().default(""),
    tool_calls: z.array(ToolCallSchema).optional()
  })
});

type Message = { role: "system" | "user" | "assistant" | "tool"; content: string; tool_calls?: unknown };
type TraceEntry = { tool: string; arguments: Record<string, unknown>; result: unknown };

const model = process.env.OLLAMA_MODEL ?? "qwen3:8b";
const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
const actionRetryEnabled = process.env.ACTION_RETRY === "1";
const trace: TraceEntry[] = [];
const actions: AgentAction[] = [];
let actionReminderCount = 0;
const SandboxArgsSchema = z.object({ action: z.string().min(1), provider: z.string().min(1) });

function objectArguments(value: Record<string, unknown> | string): Record<string, unknown> {
  return typeof value === "string" ? z.record(z.unknown()).parse(JSON.parse(value)) : value;
}

async function callNative(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  const value = result.structuredContent ?? result.content;
  trace.push({ tool: name, arguments: args, result: value });
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(value)}`);
  return value;
}

async function runReceiverAgent(input: ReceiverAgentInput): Promise<ReceiverAgentOutcome> {
  const nativeNames = new Set(["brain_resume_state", "brain_handoff_state", "brain_search"]);
  const listed = await input.client.listTools();
  const nativeTools = listed.tools.filter((tool) => nativeNames.has(tool.name));
  if (nativeTools.length !== nativeNames.size) throw new Error("Required One Brain MCP tools are unavailable");
  const serverInstructions = input.client.getInstructions() ?? "";
  const messages: Message[] = [
    {
      role: "system",
      content: `${serverInstructions}\n\nThis is an isolated continuation test; host auto-capture setup is already managed. Inspect One Brain before acting. Use only retrieved evidence. Call simulate_next_action to safely record the concrete action and provider you chose. Then state the action, why, and the current provider. Cite the task, decision, provider fact, and next-action fact with their record references. Do not assume prior session state or reveal another actor's private information.`
    },
    {
      role: "user",
      content: JSON.stringify({
        request: input.prompt,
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
      description: "Record a safe dry-run of the next concrete work action and the current provider. It does not call any external service.",
      parameters: {
        type: "object",
        properties: { action: { type: "string" }, provider: { type: "string" } },
        required: ["action", "provider"],
        additionalProperties: false
      }
    }
  });

  for (let turn = 0; turn < 8; turn += 1) {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, tools, stream: false, think: false, options: { temperature: 0 } }),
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
      if (actionRetryEnabled && actions.length === 0 && actionReminderCount === 0) {
        actionReminderCount += 1;
        trace.push({
          tool: "host.action_reminder",
          arguments: {},
          result: { firstAttemptAnswer: completion.message.content }
        });
        messages.push({
          role: "user",
          content: "You described a concrete next action but did not call simulate_next_action. Call it once with the action and current provider, then give the final answer with the exact evidence references."
        });
        continue;
      }
      return { answer: completion.message.content, actions };
    }
    for (const item of calls) {
      const name = item.function.name;
      const args = objectArguments(item.function.arguments);
      if (name === "simulate_next_action") {
        const safeArgs = SandboxArgsSchema.parse(args);
        actions.push({ name, arguments: safeArgs });
        messages.push({ role: "tool", content: JSON.stringify({ recorded: true, externalSideEffect: false }) });
        continue;
      }
      if (!nativeNames.has(name)) throw new Error(`Agent requested unexpected tool: ${name}`);
      const value = await callNative(input.client, name, args);
      messages.push({ role: "tool", content: JSON.stringify(value) });
    }
  }
  throw new Error("Agent did not produce a final answer within eight turns");
}

const { observation, score } = await runOneBrainTransportCase(runReceiverAgent);
const outputDir = mkdtempSync(join(tmpdir(), "one-brain-agent-h2h-"));
const outputPath = join(outputDir, "observation.json");
writeFileSync(outputPath, `${JSON.stringify({ observation, score, trace }, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({
  model,
  observationPath: outputPath,
  toolNames: [...trace.map((item) => item.tool), ...actions.map((item) => item.name)],
  actionRetryEnabled,
  actionReminderCount,
  validAgentRun: trace.length > 0,
  score,
  agentAnswer: observation.agentAnswer
}, null, 2)}\n`);
