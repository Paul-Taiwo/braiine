import { createHash, randomUUID } from "node:crypto";
import type { Claims, McpToolName, RetrievalProfile } from "@one-brain/contracts";
import { McpToolError, type LifecycleContext } from "./types.js";

export function profileRetentionDays(profile: RetrievalProfile): number {
  switch (profile) {
    case "audit":
      return 120;
    case "deep":
      return 60;
    case "handoff":
    case "standard":
    default:
      return 30;
  }
}

export function profileLimits(profile: RetrievalProfile): { commitments: number; events: number; decisions: number; facts: number } {
  switch (profile) {
    case "audit":
    case "deep":
      return { commitments: 20, events: 20, decisions: 15, facts: 20 };
    case "handoff":
      return { commitments: 20, events: 10, decisions: 10, facts: 15 };
    case "standard":
    default:
      return { commitments: 10, events: 10, decisions: 10, facts: 15 };
  }
}

export function parseVersionEventId(version: string): string {
  const hashSep = version.indexOf("#");
  const eventPart = hashSep >= 0 ? version.slice(hashSep + 1) : version;
  const vSep = eventPart.lastIndexOf(":v");
  if (vSep > 0) return eventPart.slice(0, vSep);
  return eventPart;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function coerceIdentity(rawInput: unknown, claims: Claims): unknown {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  const input = rawInput as Record<string, unknown>;
  if (Object.hasOwn(input, "asOf") || Object.hasOwn(input, "as_of")) {
    throw new McpToolError(
      "AS_OF_UNSUPPORTED",
      "Point-in-time queries are not supported. Current-state results must not be treated as historical snapshots."
    );
  }
  const tenantId = typeof input.tenantId === "string" && input.tenantId.length > 0 ? input.tenantId : claims.tenant_id;
  // actorId is the isolation principal — always the authenticated subject, never
  // a client-supplied value (which would let one user read another's private data).
  // Ownership is also an authenticated identity field. Normalize it before
  // lifecycle/idempotency keys are derived, so forged owners cannot create
  // distinct receipts for otherwise identical writes.
  return {
    ...input,
    tenantId,
    actorId: claims.sub,
    ...(Object.hasOwn(input, "storedBy") ? { storedBy: claims.sub } : {})
  };
}

export function coerceScope(rawInput: unknown, fallbackActorId: string): unknown {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  const input = rawInput as Record<string, unknown>;
  // fallbackActorId is the authenticated subject; ignore any client-supplied actorId.
  const actorId = fallbackActorId;

  if (input.scope === undefined) {
    return { ...input, scope: { scopeType: "individual", scopeId: actorId } };
  }
  if (!input.scope || typeof input.scope !== "object" || Array.isArray(input.scope)) {
    throw new McpToolError("INVALID_SCOPE", "Scope must be an object with scopeType and scopeId");
  }

  const raw = input.scope as Record<string, unknown>;
  const projectId = raw.projectId ?? raw.project;
  const scopeType = raw.scopeType ?? "individual";
  // An individual scope is always owned by the authenticated subject — a client
  // cannot target another user's individual scope by supplying their id.
  const scopeId = scopeType === "individual" ? actorId : (raw.scopeId ?? actorId);

  return {
    ...input,
    scope: {
      ...raw,
      scopeType,
      scopeId,
      ...(projectId ? { projectId } : {})
    }
  };
}

export function toRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpToolError("TEMPORARY_UNAVAILABLE", "Invalid tool input payload");
  }
  return value as Record<string, unknown>;
}

export function extractTenantId(input: unknown): string {
  const record = toRecord(input);
  const tenantId = record.tenantId;
  if (typeof tenantId !== "string" || tenantId.length === 0) {
    throw new McpToolError("TEMPORARY_UNAVAILABLE", "Input is missing tenantId");
  }
  return tenantId;
}

export function deriveLifecycleContext(input: unknown, fallbackActorId: string, claims?: Claims): LifecycleContext {
  const record = toRecord(input);
  const tenantId = typeof record.tenantId === "string" && record.tenantId.length > 0 ? record.tenantId : "unknown-tenant";
  const actorId = typeof record.actorId === "string" && record.actorId.length > 0 ? record.actorId : fallbackActorId;
  const agentId = claims?.client_id ?? null;
  const rawScope = record.scope;

  if (rawScope && typeof rawScope === "object" && !Array.isArray(rawScope)) {
    const scope = rawScope as Record<string, unknown>;
    const scopeType = scope.scopeType;
    const scopeId = scope.scopeId;

    if (
      (scopeType === "individual" || scopeType === "org") &&
      typeof scopeId === "string" &&
      scopeId.length > 0
    ) {
      return {
        tenantId,
        actorId,
        agentId,
        scope: {
          scopeType,
          scopeId,
          projectId: typeof scope.projectId === "string" ? scope.projectId : undefined,
          workflowId: typeof scope.workflowId === "string" ? scope.workflowId : undefined,
          entityId: typeof scope.entityId === "string" ? scope.entityId : undefined
        }
      };
    }
  }

  return {
    tenantId,
    actorId,
    agentId,
    scope: { scopeType: "individual", scopeId: actorId }
  };
}

export function buildLifecycleKeys(tool: McpToolName, context: LifecycleContext, input: unknown): { correlationKey: string; idBase: string } {
  const seed = stableStringify({
    tenantId: context.tenantId,
    actorId: context.actorId,
    scope: context.scope,
    tool,
    input
  });
  const correlationKey = createHash("sha256").update(seed).digest("hex").slice(0, 16);
  return {
    correlationKey,
    idBase: `tool_call_${context.tenantId}_${context.actorId}_${context.scope.scopeType}_${context.scope.scopeId}_${tool}_${correlationKey}_${randomUUID()}`
  };
}
