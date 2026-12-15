import { buildReadHandlers, buildWriteHandlers, dispatchToolCall, type ToolRegistry } from "@one-brain/mcp-server";
import type { Claims } from "@one-brain/contracts";
import { writeScope, type Claims as ModelClaims, type Op } from "../model.js";
import { attempt } from "./outcome.js";
import {
  claimsFor,
  extractedFrom,
  realScope,
  recordPayload,
  realId,
  register,
  revisionFields,
  type DriverResult,
  type Fixture,
  type WriteOp
} from "./fixture.js";

function registry(claims: Claims, extracted: ModelClaims): ToolRegistry {
  return { ...buildReadHandlers(claims), ...buildWriteHandlers(claims, { extract: async () => extractedFrom(extracted) }) } as ToolRegistry;
}

const TOOLS = { fact: "brain_upsert_fact", decision: "brain_record_decision", task: "brain_record_task" } as const;

export async function mcpWrite(fixture: Fixture, op: WriteOp): Promise<DriverResult> {
  if (op.record.type === "convention") return { outcome: "unsupported", note: "MCP has no direct convention write" };
  const tool = TOOLS[op.record.type];
  const input = { ...recordPayload(fixture, op), tenantId: fixture.tenants.t1,
    scope: realScope(fixture, writeScope(op.principal, op.scope)),
    ...revisionFields(op) };
  const result = await attempt(() => dispatchToolCall({ tool, input }, undefined,
    { claims: claimsFor(fixture, op.principal) }));
  if (result.outcome === "ok") register(fixture, op.record.id, realId(fixture, op.record.id));
  return result;
}

export async function mcpExtract(fixture: Fixture, op: Extract<Op, { type: "extract" }>): Promise<DriverResult> {
  const claims = claimsFor(fixture, op.principal);
  return attempt(() => dispatchToolCall({ tool: "brain_ingest_text", input: {
    tenantId: fixture.tenants.t1, scope: realScope(fixture, writeScope(op.principal, op.scope)),
    content: JSON.stringify(op.claims), format: "markdown"
  } }, registry(claims, op.claims), { claims }));
}

export async function mcpCapture(fixture: Fixture, op: Extract<Op, { type: "capture" }>): Promise<DriverResult> {
  return attempt(() => dispatchToolCall({ tool: "brain_capture_event", input: {
    tenantId: fixture.tenants.t1, scope: realScope(fixture, writeScope(op.principal, op.scope)),
    eventType: "note.captured", payload: { summary: `capture ${op.opKey}` },
    provenance: { idempotencyKey: `${fixture.run}-${op.opKey}`,
      evidenceLinks: [{ linkType: "evidence", targetRef: `trace://${fixture.run}-${op.traceId}` }] }
  } }, undefined, { claims: claimsFor(fixture, op.principal) }));
}
