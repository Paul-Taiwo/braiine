import { ErrorCodes, type Claims, type McpToolName } from "@one-brain/contracts";
import type { PolicyEngine } from "@one-brain/policy-engine";
import type { SharedScope } from "@one-brain/contracts";

export const CONTRACT_ERROR_CODES = new Set<string>(ErrorCodes);

export class McpToolError extends Error {
  constructor(public code: (typeof ErrorCodes)[number], message: string) {
    super(message);
  }
}

export type ToolRegistry = Record<McpToolName, (input: unknown) => Promise<unknown>>;

export type DispatchOptions = {
  claims: Claims;
  policyEngine?: PolicyEngine;
};

export const TOOL_TO_SCOPE: Record<McpToolName, string> = {
  "brain_context_packet": "brain.read",
  "brain_search": "brain.read",
  "brain_get_timeline": "brain.read",
  "brain_upsert_fact": "brain.write",
  "brain_record_decision": "brain.write",
  "brain_record_task": "brain.write",
  "brain_dismiss_possible_duplicate": "brain.write",
  "brain_feedback": "brain.write",
  "brain_resume_state": "brain.read",
  "brain_handoff_state": "brain.read",
  "brain_state_diff": "brain.read",
  "brain_evidence_trace": "brain.read",
  "brain_capture_event": "brain.write",
  "brain_get_conventions": "brain.read",
  "brain_profile": "brain.read",
  "brain_fact_history": "brain.read",
  "brain_decision_history": "brain.read",
  "brain_ingest_text": "brain.write",
  "brain_artifact_list": "brain.read",
  "brain_artifact_read": "brain.read",
  "brain_skills_available": "brain.read",
  "brain_skill_read": "brain.read",
  "brain_skill_file": "brain.read",
  "brain_upsert_entity": "brain.write",
  "brain_upsert_edge": "brain.write",
  "brain_graph_search": "brain.read",
  "brain_setup_capture": "brain.write"
};

// Hook tokens (minted by brain_setup_capture for lifecycle-hook scripts) are
// issued with the narrower "brain.capture" scope instead of "brain.write" —
// they live in a plaintext credentials file and get shipped by a bash script
// on every tool call, so a leak should only expose event capture, not the
// ability to write facts/decisions or mint further tokens. brain_capture_event
// is the one tool that scope needs to authorize.
const SCOPE_ALTERNATIVES: Partial<Record<McpToolName, readonly string[]>> = {
  "brain_capture_event": ["brain.capture"],
};

/** The scope from TOOL_TO_SCOPE[tool] or SCOPE_ALTERNATIVES[tool] that the actor already holds. */
export function resolveGrantedScope(tool: McpToolName, actorScopes: readonly string[]): string {
  const primary = TOOL_TO_SCOPE[tool];
  if (actorScopes.includes(primary)) return primary;
  const alternative = (SCOPE_ALTERNATIVES[tool] ?? []).find((scope) => actorScopes.includes(scope));
  return alternative ?? primary;
}

export type LifecycleContext = {
  tenantId: string;
  actorId: string;
  agentId: string | null;
  scope: SharedScope;
};
