import { ZodError } from "zod";
import { createHash } from "node:crypto";
import { ErrorCodes, type McpToolName } from "@one-brain/contracts";
import { appendEventLog } from "@one-brain/ingest-service";
import { McpToolError, CONTRACT_ERROR_CODES, type LifecycleContext } from "./types.js";

type ContractErrorCode = (typeof ErrorCodes)[number];

export function normalizeErrorPayload(error: unknown): Record<string, unknown> {
  const normalized = error instanceof McpToolError ? error : normalizeToolErrorForLifecycle(error);
  return {
    code: normalized.code,
    message: normalized.message,
    name: normalized.name
  };
}

export function normalizeToolErrorForLifecycle(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error;
  }

  const maybeCode = (error as { code?: string })?.code;
  if (maybeCode && CONTRACT_ERROR_CODES.has(maybeCode)) {
    return new McpToolError(maybeCode as ContractErrorCode, (error as Error).message);
  }

  if (error instanceof ZodError) {
    console.error("[mcp] input validation error", error.message);
    const fields = error.issues.map((issue) => {
      const path = issue.path.length ? issue.path.join(".") : "input";
      return issue.code === "invalid_type"
        ? `${path}: expected ${path === "expectedRevision" ? "integer" : issue.expected}`
        : `${path}: ${issue.message}`;
    });
    return new McpToolError("TEMPORARY_UNAVAILABLE", fields.join("; "));
  }

  console.error("[mcp] unexpected tool failure", error);
  return new McpToolError("TEMPORARY_UNAVAILABLE", "Tool failed to complete");
}

export async function emitLifecycleEvent(params: {
  eventType: "tool_call.start" | "tool_call.success" | "tool_call.failure";
  tool: McpToolName;
  context: LifecycleContext;
  correlationKey: string;
  idempotencyBase: string;
  startedAt: string;
  finishedAt?: string;
  latencyMs?: number;
  payload?: Record<string, unknown>;
}): Promise<void> {
  const payload = {
    tenantId: params.context.tenantId,
    actorId: params.context.actorId,
    scope: params.context.scope,
    tool: params.tool,
    startedAt: params.startedAt,
    finishedAt: params.finishedAt ?? null,
    latencyMs: params.latencyMs ?? null,
    ...(params.payload ?? {})
  };

  await appendEventLog({
    id: `evt_${createHash("sha256").update(`${params.idempotencyBase}:${params.eventType}`).digest("hex")}`,
    kind: "audit",
    tenantId: params.context.tenantId,
    actorId: params.context.actorId,
    agentId: params.context.agentId,
    eventType: params.eventType,
    sourceType: "mcp",
    sourceRef: `tool://${params.tool}`,
    scope: params.context.scope,
    payloadJson: payload,
    provenanceJson: {
      source: "mcp-server.dispatch",
      correlationKey: params.correlationKey,
      eventType: params.eventType,
      idempotencyKey: `${params.idempotencyBase}_${params.eventType}`
    },
    idempotencyKey: `${params.idempotencyBase}_${params.eventType}`
  });
}
