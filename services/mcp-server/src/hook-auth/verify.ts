import { createHash } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import type { Claims } from "@one-brain/contracts";
import { HOOK_TOKEN_PREFIX } from "./issue.js";

const HOOK_CLIENT_PREFIX = "hook:";

export interface VerifiedHookToken {
  id: string;
  userId: string;
  tenantId: string;
  personalTenantId: string | null;
  scopes: string[];
}

/** Cheap check before hitting the DB. */
export function isHookToken(rawAuth: string | undefined | null): boolean {
  if (!rawAuth) return false;
  const token = rawAuth.replace(/^Bearer\s+/i, "");
  return token.startsWith(HOOK_TOKEN_PREFIX);
}

export async function verifyHookToken(rawAuth: string): Promise<VerifiedHookToken | null> {
  const token = rawAuth.replace(/^Bearer\s+/i, "");
  if (!token.startsWith(HOOK_TOKEN_PREFIX)) return null;

  const tokenHash = createHash("sha256").update(token).digest("hex");
  const row = await prisma.hookToken.findFirst({
    where: { tokenHash, revokedAt: null },
    select: {
      id: true,
      userId: true,
      tenantId: true,
      personalTenantId: true,
      scopes: true,
    },
  });
  if (!row) return null;

  return {
    id: row.id,
    userId: row.userId,
    tenantId: row.tenantId,
    personalTenantId: row.personalTenantId,
    scopes: row.scopes,
  };
}

/**
 * Shape the verified hook token into the same Claims object the JWT
 * path produces, so all downstream handlers (enforceTenantAndPolicy,
 * actor/scope checks, agentId attribution) work without modification.
 *
 * `client_id` is synthesised from the hook token's row id so events
 * captured via the hook get attributed to a unique identity in the
 * dashboard's recent-activity feed.
 */
export function toClaims(hook: VerifiedHookToken): Claims {
  return {
    sub: hook.userId,
    tenant_id: hook.tenantId,
    personal_tenant_id: hook.personalTenantId ?? undefined,
    client_id: `${HOOK_CLIENT_PREFIX}${hook.id}`,
    scopes: hook.scopes,
    roles: ["member"],
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    jti: `hook-${hook.id}-${Date.now()}`,
  };
}

export function hookTokenIdOf(claims: Claims): string | null {
  return claims.client_id?.startsWith(HOOK_CLIENT_PREFIX) ? claims.client_id.slice(HOOK_CLIENT_PREFIX.length) : null;
}

/**
 * Fire-and-forget telemetry update. Never blocks the request.
 */
export function recordHookTokenUsage(id: string, ip: string | undefined, ua: string | undefined): void {
  prisma.hookToken.update({
    where: { id },
    data: {
      lastUsedAt: new Date(),
      lastUsedIp: ip ?? null,
      lastUsedUa: ua ?? null,
      callCount: { increment: 1 },
    },
  }).catch(() => {
    // Telemetry must never break the request path.
  });
}
