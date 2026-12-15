import type { Claims, McpToolName } from "@one-brain/contracts";
import type { PolicyEngine } from "@one-brain/policy-engine";
import { prisma } from "@one-brain/ingest-service";
import { enforceToolAcl, loadAclRules, postFilterByAcl, redactDeep } from "./safety.js";
import { httpAccessRole, isMemberOfTenant } from "./access.js";
import { McpToolError, TOOL_TO_SCOPE, resolveGrantedScope } from "./types.js";
import { toRecord, extractTenantId } from "./helpers.js";

export async function enforceTenantAndPolicy(
  tool: McpToolName,
  input: unknown,
  claims: Claims,
  policyEngine: PolicyEngine
): Promise<{ tenantId: string; traceId: string }> {
  const now = Math.floor(Date.now() / 1000);

  if (claims.exp !== undefined && claims.exp < now) {
    throw new McpToolError("UNAUTHORIZED_SCOPE", "Token has expired");
  }

  const tenantId = extractTenantId(input);
  if (!(await isMemberOfTenant(claims, tenantId))) {
    throw new McpToolError("TENANT_MISMATCH", "Input tenantId does not match authenticated tenant");
  }

  const resolvedRole = httpAccessRole(claims, tenantId);
  if (resolvedRole) claims.roles = [resolvedRole];
  else {
    const membership = await prisma.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: claims.sub, tenantId } },
      select: { role: true }
    });
    if (membership) claims.roles = [membership.role];
  }

  const grantedScope = resolveGrantedScope(tool, claims.scopes ?? []);
  const decision = policyEngine.check({
    actorId: claims.sub,
    tenantId: claims.tenant_id,
    action: tool,
    resource: "brain.memory",
    requiredScopes: [grantedScope],
    actorScopes: claims.scopes
  });

  if (!decision.allowed) {
    if (decision.reason === "deny_missing_scope") {
      throw new McpToolError("UNAUTHORIZED_SCOPE", `Missing required scope: ${TOOL_TO_SCOPE[tool]}`);
    }
    throw new McpToolError("POLICY_DENIED", "Policy denied this action");
  }

  const aclRules = await loadAclRules(tenantId, claims);
  try {
    enforceToolAcl(aclRules, tool);
  } catch {
    throw new McpToolError("POLICY_DENIED", `ACL denied tool ${tool}`);
  }

  return { tenantId, traceId: decision.traceId };
}

export function enforceWritePermission(
  tenantId: string,
  claims: Claims,
  scope?: { scopeType?: string; scopeId?: string },
): void {
  if (claims.personal_tenant_id && tenantId === claims.personal_tenant_id) {
    return;
  }
  if (tenantId === claims.tenant_id) {
    // A member may always write their own individual-scoped data (e.g. session
    // auto-capture); only org-scoped writes require owner/admin.
    if (scope?.scopeType === "individual" && scope.scopeId === claims.sub) {
      return;
    }
    const roles = claims.roles ?? [];
    if (!roles.includes('owner') && !roles.includes('admin')) {
      throw new McpToolError("INSUFFICIENT_PERMISSIONS", "Members cannot write to org knowledge. Only owners and admins can.");
    }
    return;
  }
  throw new McpToolError("TENANT_MISMATCH", "Write tenantId does not match authenticated tenant");
}

export function applyPostFilters(tool: McpToolName, output: unknown, aclRules: Awaited<ReturnType<typeof loadAclRules>>): unknown {
  const redacted = redactDeep(output);

  if (tool === "brain_search") {
    const record = toRecord(redacted);
    const hits = Array.isArray(record.hits) ? (record.hits as Array<{ id: string }>) : [];
    return { ...record, hits: postFilterByAcl(aclRules, "search_hit", hits) };
  }

  if (tool === "brain_get_timeline") {
    const record = toRecord(redacted);
    const events = Array.isArray(record.events) ? (record.events as Array<{ id: string }>) : [];
    return { ...record, events: postFilterByAcl(aclRules, "event", events) };
  }

  if (tool === "brain_decision_history") {
    const record = toRecord(redacted);
    const decisionId = typeof record.decisionId === "string" ? record.decisionId : "";
    if (postFilterByAcl(aclRules, "decision", [{ id: decisionId }]).length === 0) {
      return { ...record, history: [], nextBeforeRevision: null };
    }
  }

  if (tool === "brain_fact_history") {
    const record = toRecord(redacted);
    const history = Array.isArray(record.history) ? record.history as Array<{ id: string }> : [];
    return { ...record, history: postFilterByAcl(aclRules, "fact", history) };
  }

  if (tool === "brain_context_packet") {
    const record = toRecord(redacted);
    const facts = postFilterByAcl(aclRules, "fact", Array.isArray(record.facts) ? (record.facts as Array<{ id: string }>) : []);
    const decisions = postFilterByAcl(aclRules, "decision", Array.isArray(record.decisions) ? (record.decisions as Array<{ id: string }>) : []);
    const tasks = postFilterByAcl(aclRules, "task", Array.isArray(record.tasks) ? (record.tasks as Array<{ id: string }>) : []);
    return {
      ...record,
      facts,
      decisions,
      tasks,
      citations: [
        ...facts.map((item) => ({ id: item.id, ref: `fact://${item.id}` })),
        ...decisions.map((item) => ({ id: item.id, ref: `decision://${item.id}` })),
        ...tasks.map((item) => ({ id: item.id, ref: `task://${item.id}` }))
      ]
    };
  }

  return redacted;
}
