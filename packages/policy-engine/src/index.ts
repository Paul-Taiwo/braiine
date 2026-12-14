import { randomUUID } from "node:crypto";

export type PolicyCheckInput = {
  actorId: string;
  tenantId: string;
  action: string;
  resource: string;
  requiredScopes?: string[];
  actorScopes?: string[];
};

export type PolicyDecision = {
  allowed: boolean;
  reason: "allow" | "deny_missing_scope" | "deny_by_default";
  traceId: string;
};

export interface PolicyEngine {
  check(input: PolicyCheckInput): PolicyDecision;
}

export class DefaultPolicyEngine implements PolicyEngine {
  check(input: PolicyCheckInput): PolicyDecision {
    const hasIdentity = Boolean(input.actorId && input.tenantId && input.action && input.resource);
    if (!hasIdentity) {
      return { allowed: false, reason: "deny_by_default", traceId: `trace_${randomUUID()}` };
    }

    const requiredScopes = input.requiredScopes ?? [];
    // Default-deny: an action with no declared required scope is not authorized.
    if (requiredScopes.length === 0) {
      return { allowed: false, reason: "deny_by_default", traceId: `trace_${randomUUID()}` };
    }

    const actorScopes = new Set(input.actorScopes ?? []);
    const missingScope = requiredScopes.find((scope) => !actorScopes.has(scope));

    if (missingScope) {
      return { allowed: false, reason: "deny_missing_scope", traceId: `trace_${randomUUID()}` };
    }

    return { allowed: true, reason: "allow", traceId: `trace_${randomUUID()}` };
  }
}
