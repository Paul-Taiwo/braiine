import type { CapturedPair } from "./capture.js";

export const CAPTURE_MAX_PAIR_CHARS = Number(process.env.ONE_BRAIN_CAPTURE_MAX_PAIR_CHARS ?? "2000");
export const CAPTURE_MAX_PROMPT_CHARS = Number(process.env.ONE_BRAIN_CAPTURE_MAX_PROMPT_CHARS ?? "8000");
export const CAPTURE_MAX_STORED_PAIR_CHARS = 16000;
export const CAPTURE_MAX_NAME_CHARS = 200;
export const CAPTURE_RECORDED_LINE_CHARS = 240;
export const TURN_END_EVENTS = new Set(["hook.stop", "hook.sessionend", "hook.post_cascade_response"]);

const CAPTURE_EVENT_TOOL = "brain_capture_event";
const SESSION_START_EVENT = "hook.sessionstart";
const OWN_TOOL_PREFIX = "brain_";
const STORED_PROMPT_MARKER = "prompt";
const PAIR_SEPARATOR = "\n\n---\n\n";

type HookInput = { eventType: string; payload: Record<string, unknown> };

export type ClassifiedPair =
  | { kind: "prompt"; eventType: string; prompt: string }
  | { kind: "toolResult"; eventType: string; toolName: string; toolInput: unknown; toolResponse: unknown }
  | ({ kind: "toolStart" | "turnEnd" | "sessionStart" | "other" } & HookInput)
  | { kind: "plain" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hookInput(pair: CapturedPair): HookInput | undefined {
  if (pair.tool !== CAPTURE_EVENT_TOOL || !isRecord(pair.input)) return undefined;
  const { eventType, payload } = pair.input;
  return typeof eventType === "string" && isRecord(payload) ? { eventType, payload } : undefined;
}

export function classify(pair: CapturedPair): ClassifiedPair {
  const hook = hookInput(pair);
  if (!hook) return { kind: "plain" };
  const { eventType, payload } = hook;
  if (typeof payload.prompt === "string" && payload.prompt.length > 0) {
    return { kind: "prompt", eventType, prompt: payload.prompt };
  }
  if (TURN_END_EVENTS.has(eventType)) return { kind: "turnEnd", eventType, payload };
  if (typeof payload.tool_name === "string") {
    return "tool_response" in payload
      ? { kind: "toolResult", eventType, toolName: payload.tool_name, toolInput: payload.tool_input, toolResponse: payload.tool_response }
      : { kind: "toolStart", eventType, payload };
  }
  if (eventType === SESSION_START_EVENT) return { kind: "sessionStart", eventType, payload };
  return { kind: "other", eventType, payload };
}

export function isHookPair(pair: CapturedPair): boolean {
  return classify(pair).kind !== "plain";
}

export function extractionKind(pair: CapturedPair): string {
  const classified = classify(pair);
  if (classified.kind === "toolResult") return `${name(classified.eventType)}:${name(classified.toolName)}`;
  return classified.kind === "plain" ? pair.tool : name(classified.eventType);
}

export function isOwnToolEvent(pair: CapturedPair): boolean {
  const toolName = hookInput(pair)?.payload.tool_name;
  return typeof toolName === "string" && (toolName.split("__").pop() ?? "").startsWith(OWN_TOOL_PREFIX);
}

function capped(value: unknown): string {
  return (JSON.stringify(value) ?? "").slice(0, CAPTURE_MAX_PAIR_CHARS);
}

function name(value: string): string {
  return value.slice(0, CAPTURE_MAX_NAME_CHARS);
}

function renderPair(pair: CapturedPair): string {
  const classified = classify(pair);
  switch (classified.kind) {
    case "prompt":
      return `User: ${classified.prompt.slice(0, CAPTURE_MAX_PROMPT_CHARS)}`;
    case "toolResult":
      return `Tool ${name(classified.toolName)}\nInput: ${capped(classified.toolInput)}\nResult: ${capped(classified.toolResponse)}`;
    case "plain": {
      const header = pair.activatedSkill ? `Tool: ${pair.tool} (under skill: ${pair.activatedSkill})` : `Tool: ${pair.tool}`;
      return `${header}\nInput: ${capped(pair.input)}\nOutput: ${capped(pair.output)}`;
    }
    default:
      return `Event ${name(classified.eventType)}: ${capped(classified.payload)}`;
  }
}

function render(pair: CapturedPair): string {
  return pair.rendered ?? renderPair(pair);
}

function stampPayload(pair: CapturedPair): Record<string, unknown> {
  const classified = classify(pair);
  if (classified.kind === "prompt") return { prompt: STORED_PROMPT_MARKER };
  if (classified.kind === "toolResult") return { tool_name: name(classified.toolName), tool_response: null };
  return {};
}

export function compactPair(pair: CapturedPair): CapturedPair {
  const rendered = renderPair(pair).slice(0, CAPTURE_MAX_STORED_PAIR_CHARS);
  const classified = classify(pair);
  const compact: CapturedPair = { tool: pair.tool, input: null, output: null, ts: pair.ts, rendered };
  if (pair.activatedSkill) compact.activatedSkill = pair.activatedSkill;
  if (classified.kind !== "plain") compact.input = { eventType: name(classified.eventType), payload: stampPayload(pair) };
  return compact;
}

export function recordedLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, CAPTURE_RECORDED_LINE_CHARS).replace(/[\uD800-\uDBFF]$/, "");
}

export function recordedBlock(lines: string[]): string {
  return lines.length === 0 ? "" : `Already recorded:\n${lines.map((line) => `- ${line}`).join("\n")}${PAIR_SEPARATOR}`;
}

export function serialize(pairs: CapturedPair[]): string {
  return pairs.map(render).join(PAIR_SEPARATOR);
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function truncate(pairs: CapturedPair[], maxTokens: number): CapturedPair[] {
  const remaining = [...pairs];
  while (remaining.length > 1 && estimateTokens(serialize(remaining)) > maxTokens) {
    const oldestNonPrompt = remaining.findIndex((pair) => classify(pair).kind !== "prompt");
    remaining.splice(Math.max(oldestNonPrompt, 0), 1);
  }
  return remaining;
}

export function hasPrompt(pairs: CapturedPair[]): boolean {
  return pairs.some((pair) => classify(pair).kind === "prompt");
}
