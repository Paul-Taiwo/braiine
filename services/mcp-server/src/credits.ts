import {
  DEGRADED_HIT_LIMIT,
  RETRIEVAL_TOOL_NAMES,
  enforcementEnabled,
  recordRetrieval,
  resolveEntitlement,
  type Entitlement
} from "@one-brain/billing";
import type { Claims } from "@one-brain/contracts";
import { McpToolError } from "./types.js";

export const RETRIEVAL_TOOLS = new Set<string>(RETRIEVAL_TOOL_NAMES);

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { entitlement: Entitlement; expiresAt: number }>();

export async function checkRetrievalEntitlement(claims: Claims): Promise<Entitlement> {
  const key = `${claims.tenant_id}:${claims.sub}`;
  const cached = cache.get(key);
  const now = Date.now();
  let entitlement = cached && cached.expiresAt > now ? cached.entitlement : null;

  if (!entitlement) {
    entitlement = await resolveEntitlement({ tenantId: claims.tenant_id, userId: claims.sub });
    cache.set(key, { entitlement, expiresAt: now + CACHE_TTL_MS });
  }

  if (enforcementEnabled() && entitlement.status === "dormant") {
    throw new McpToolError(
      "SUBSCRIPTION_REQUIRED",
      "This workspace's trial has ended and it has no active plan. Retrieval is paused — your data is intact and writes still work. Pick a plan in the OneBrain dashboard to resume."
    );
  }
  return entitlement;
}

export function applyCreditNotices(tool: string, output: unknown, ent: Entitlement): unknown {
  if (!enforcementEnabled()) return output;
  if (!RETRIEVAL_TOOLS.has(tool)) return output;
  if (!ent.warn && !ent.exhausted) return output;
  if (typeof output !== "object" || output === null) return output;

  const result = { ...(output as Record<string, unknown>) };
  const notices: string[] = [];

  if (ent.exhausted) {
    if (Array.isArray(result.hits)) result.hits = result.hits.slice(0, DEGRADED_HIT_LIMIT);
    notices.push(
      `Monthly retrieval credit limit reached (${ent.creditsUsed.toLocaleString("en-US")}/${ent.creditLimit.toLocaleString("en-US")}). Results are degraded until the period resets — upgrade in the OneBrain dashboard for full results.`
    );
  } else {
    notices.push(
      `Retrieval credits at ${Math.floor((ent.creditsUsed / ent.creditLimit) * 100)}% (${ent.creditsUsed.toLocaleString("en-US")}/${ent.creditLimit.toLocaleString("en-US")}) for this billing period.`
    );
  }

  result.notices = notices;
  return result;
}

export async function meterRetrieval(ent: Entitlement): Promise<void> {
  try {
    await recordRetrieval(ent.billingTenantId);
  } catch {
    // Metering must never fail a retrieval.
  }
}

export function clearEntitlementCache(): void {
  cache.clear();
}
