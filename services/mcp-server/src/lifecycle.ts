import { ZodError } from "zod";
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
    return new McpToolError("TEMPORARY_UNAVAILABLE", "Invalid tool input payload");
  }

  // Never surface raw error messages (Prisma/DB internals) to the client.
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
    id: `evt_${params.correlationKey}_${params.eventType.replace("tool_call.", "")}`,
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
