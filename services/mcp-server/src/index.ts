import {
  McpToolRequestSchema,
  McpToolResponseSchema,
  type McpToolName,
  type McpToolRequest,
  type McpToolResponse
} from "@one-brain/contracts";
import { DefaultPolicyEngine } from "@one-brain/policy-engine";
import {
  appendEventLog,
  enqueueConsolidation,
  recordPolicyTrace
} from "@one-brain/ingest-service";
import { detectPiiFindings, loadAclRules } from "./safety.js";
import { McpToolError, type ToolRegistry, type DispatchOptions } from "./types.js";
import { deriveLifecycleContext, buildLifecycleKeys, coerceIdentity } from "./helpers.js";
import { normalizeErrorPayload, normalizeToolErrorForLifecycle, emitLifecycleEvent } from "./lifecycle.js";
import { enforceTenantAndPolicy, applyPostFilters } from "./policy.js";
import { RETRIEVAL_TOOLS, checkRetrievalEntitlement, applyCreditNotices, meterRetrieval } from "./credits.js";
import { buildReadHandlers } from "./handlers-read.js";
import { buildWriteHandlers } from "./handlers-write.js";

export { McpToolError, type ToolRegistry, type DispatchOptions } from "./types.js";
export { handleMcpRequest, buildMcpServer } from "./mcp-server.js";

export function buildDefaultRegistry(claims: import("@one-brain/contracts").Claims): ToolRegistry {
  return {
    ...buildReadHandlers(claims),
    ...buildWriteHandlers(claims)
  } as ToolRegistry;
}

export async function dispatchToolCall(
  request: unknown,
  registry: ToolRegistry | undefined = undefined,
  options: DispatchOptions
): Promise<McpToolResponse> {
  const effectiveRegistry = registry ?? buildDefaultRegistry(options.claims);
  const rawParsed: McpToolRequest = McpToolRequestSchema.parse(request);
  const parsed: McpToolRequest = { ...rawParsed, input: coerceIdentity(rawParsed.input, options.claims) };
  const handler = effectiveRegistry[parsed.tool];

  if (!handler) {
    throw new McpToolError("TEMPORARY_UNAVAILABLE", `Unsupported tool: ${parsed.tool}`);
  }

  const policy = options.policyEngine ?? new DefaultPolicyEngine();
  const { tenantId, traceId } = await enforceTenantAndPolicy(parsed.tool, parsed.input, options.claims, policy);
  const entitlement = RETRIEVAL_TOOLS.has(parsed.tool) ? await checkRetrievalEntitlement(options.claims) : null;
  const aclRules = await loadAclRules(tenantId, options.claims);

  const lifecycleContext = deriveLifecycleContext(parsed.input, options.claims.sub, options.claims);
  const { correlationKey, idBase } = buildLifecycleKeys(parsed.tool, lifecycleContext, parsed.input);
  const startedAt = new Date().toISOString();

  try {
    await emitLifecycleEvent({
      eventType: "tool_call.start",
      tool: parsed.tool,
      context: lifecycleContext,
      correlationKey,
      idempotencyBase: idBase,
      startedAt
    });
  } catch {
    // Best-effort capture should never fail tool execution.
  }

  try {
    const rawOutput = await handler(parsed.input);
    let output = applyPostFilters(parsed.tool, rawOutput, aclRules);
    if (entitlement) {
      output = applyCreditNotices(parsed.tool, output, entitlement);
      await meterRetrieval(entitlement);
    }

    const piiBefore = detectPiiFindings(rawOutput);
    const piiAfter = detectPiiFindings(output);

    await recordPolicyTrace({
      tenantId,
      packetId: `pkt_trace_${Date.now()}`,
      actorId: options.claims.sub,
      tool: parsed.tool,
      request: parsed.input,
      policyTrace: {
        traceId,
        aclRulesApplied: aclRules.length,
        piiDetected: piiAfter.length > 0,
        piiFindingCount: piiAfter.length,
        piiConfidenceMax: piiAfter.length ? Math.max(...piiAfter.map((f) => f.confidence)) : 0
      },
      outputMeta: {
        hadPostFiltering: true,
        piiRedacted: piiBefore.length > 0 && piiAfter.length === 0,
        piiBeforeCount: piiBefore.length,
        piiAfterCount: piiAfter.length
      }
    });

    const finishedAt = new Date().toISOString();
    const latencyMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));

    try {
      await emitLifecycleEvent({
        eventType: "tool_call.success",
        tool: parsed.tool,
        context: lifecycleContext,
        correlationKey,
        idempotencyBase: idBase,
        startedAt,
        finishedAt,
        latencyMs,
        payload: {
          traceId,
          provenance: {
            aclRulesApplied: aclRules.length,
            piiDetected: piiAfter.length > 0
          }
        }
      });
    } catch {
      // Best-effort capture should never fail tool execution.
    }

    const AUTO_CAPTURE_TOOLS = new Set<McpToolName>(["brain_upsert_fact", "brain_record_decision", "brain_record_task"]);
    if (AUTO_CAPTURE_TOOLS.has(parsed.tool)) {
      try {
        const autoEventId = `auto_${correlationKey}`;
        const inputRecord = parsed.input as Record<string, unknown>;
        const label =
          (typeof inputRecord.key === "string" ? inputRecord.key : null) ??
          (typeof inputRecord.title === "string" ? inputRecord.title : null) ??
          "unknown";
        const summary = `${parsed.tool.replace("brain.", "")}: ${label}`;
        await appendEventLog({
          id: autoEventId,
          tenantId: lifecycleContext.tenantId,
          actorId: lifecycleContext.actorId,
          agentId: lifecycleContext.agentId,
          eventType: `auto.${parsed.tool.replace("brain.", "")}`,
          sourceType: "mcp.auto",
          sourceRef: `tool://${parsed.tool}`,
          scope: lifecycleContext.scope,
          payloadJson: {
            tool: parsed.tool,
            correlationKey,
            summary,
            label,
            id: typeof inputRecord.id === "string" ? inputRecord.id : undefined,
            projectId: lifecycleContext.scope.projectId ?? null
          },
          provenanceJson: {
            auto: true,
            correlationKey,
            storedBy: lifecycleContext.actorId,
            source: `tool://${parsed.tool}`
          },
          idempotencyKey: `auto_${correlationKey}`
        });
        await enqueueConsolidation({ tenantId: lifecycleContext.tenantId, eventId: autoEventId });
      } catch {
        // best-effort — never block the tool response
      }
    }

    return McpToolResponseSchema.parse({
      tool: parsed.tool,
      output
    });
  } catch (error) {
    const normalized = normalizeToolErrorForLifecycle(error);
    const finishedAt = new Date().toISOString();
    const latencyMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));

    try {
      await emitLifecycleEvent({
        eventType: "tool_call.failure",
        tool: parsed.tool,
        context: lifecycleContext,
        correlationKey,
        idempotencyBase: idBase,
        startedAt,
        finishedAt,
        latencyMs,
        payload: {
          error: normalizeErrorPayload(normalized)
        }
      });
    } catch {
      // Best-effort capture should never fail tool execution.
    }

    throw normalized;
  }
}

export async function handleToolCall(req: McpToolRequest, options: DispatchOptions): Promise<unknown> {
  const result = await dispatchToolCall(req, buildDefaultRegistry(options.claims), options);
  return result.output;
}
