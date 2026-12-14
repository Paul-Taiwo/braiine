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
  "INSUFFICIENT_PERMISSIONS",
  "SUBSCRIPTION_REQUIRED"
] as const;
