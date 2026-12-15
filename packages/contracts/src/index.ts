export * from "./schemas-auth.js";
export * from "./schemas-mcp.js";
export * from "./schemas-mcp-writes.js";
export * from "./schemas-platform.js";

export const ErrorCodes = [
  "UNAUTHORIZED_SCOPE",
  "TENANT_MISMATCH",
  "BUDGET_TOO_LOW",
  "POLICY_DENIED",
  "RATE_LIMITED",
  "TEMPORARY_UNAVAILABLE",
  "SCOPE_REQUIRED",
  "INVALID_SCOPE",
  "INSUFFICIENT_PERMISSIONS",
  "IDEMPOTENCY_CONFLICT",
  "VERSION_CONFLICT",
  "STALE_PREPARE",
  "FACT_LINK_SCOPE_CONFLICT",
  "STALE_FACT_WRITE",
  "AS_OF_UNSUPPORTED",
  "SUBSCRIPTION_REQUIRED"
] as const;
