import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";

export const HOOK_TOKEN_PREFIX = "obh_";
const HOOK_TOKEN_RAW_BYTES = 24; // → 32 base64url chars → 192 bits entropy
const TOKEN_PREFIX_DISPLAY_CHARS = 12; // "obh_" + 8 chars

const DEFAULT_SCOPES = ["brain.capture"] as const;

export interface IssueHookTokenInput {
  userId: string;
  tenantId: string;
  personalTenantId?: string | null;
  label: string;
  host: string;
}

export interface IssuedHookToken {
  /** The raw token. Shown to the user once; never retrievable again. */
  raw: string;
  /** First 12 chars of the raw token — display + audit. */
  prefix: string;
  /** Row ID. */
  id: string;
  /** True if an existing token for (user, tenant, host) was reused. */
  reused: boolean;
}

function base64UrlRandom(bytes: number): string {
  return randomBytes(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Mint a hook token for (user, tenant, host). Idempotent on
 * (user, tenant, host): if a non-revoked token already exists,
 * returns its existing prefix + id with `reused: true` and no raw
 * token (the original raw was only emitted at first creation).
 */
export async function issueHookToken(input: IssueHookTokenInput): Promise<IssuedHookToken> {
  const existing = await prisma.hookToken.findFirst({
    where: {
      userId: input.userId,
      tenantId: input.tenantId,
      host: input.host,
      revokedAt: null,
    },
    select: { id: true, tokenPrefix: true },
  });
  if (existing) {
    return { raw: "", prefix: existing.tokenPrefix, id: existing.id, reused: true };
  }

  const raw = `${HOOK_TOKEN_PREFIX}${base64UrlRandom(HOOK_TOKEN_RAW_BYTES)}`;
  const prefix = raw.slice(0, TOKEN_PREFIX_DISPLAY_CHARS);

  // A revoked row for (user, tenant, host) still occupies the unique key, so a
  // plain create would 500 on reissue after a disconnect. Upsert reactivates it.
  const row = await prisma.hookToken.upsert({
    where: { userId_tenantId_host: { userId: input.userId, tenantId: input.tenantId, host: input.host } },
    create: {
      userId: input.userId,
      tenantId: input.tenantId,
      personalTenantId: input.personalTenantId ?? null,
      tokenPrefix: prefix,
      tokenHash: hash(raw),
      label: input.label,
      host: input.host,
      scopes: [...DEFAULT_SCOPES],
    },
    update: {
      personalTenantId: input.personalTenantId ?? null,
      tokenPrefix: prefix,
      tokenHash: hash(raw),
      label: input.label,
      scopes: [...DEFAULT_SCOPES],
      revokedAt: null,
    },
    select: { id: true },
  });

  return { raw, prefix, id: row.id, reused: false };
}

/**
 * Setup-flow helper: always returns a usable raw token, rotating the
 * existing row if one is already present for (user, tenant, host).
 * Use this from `brain_setup_capture` where the user expects fresh
 * credentials they can write to disk every time they run setup.
 */
export async function issueOrRotateHookToken(
  input: IssueHookTokenInput,
): Promise<IssuedHookToken & { replaced: boolean }> {
  const existing = await prisma.hookToken.findFirst({
    where: { userId: input.userId, tenantId: input.tenantId, host: input.host, revokedAt: null },
    select: { id: true },
  });
  if (existing) {
    const rotated = await rotateHookToken(existing.id, input.userId);
    if (!rotated) {
      const fresh = await issueHookToken(input);
      return { ...fresh, replaced: false };
    }
    return { raw: rotated.raw, prefix: rotated.prefix, id: existing.id, reused: false, replaced: true };
  }
  const fresh = await issueHookToken(input);
  return { ...fresh, replaced: false };
}

/**
 * Replace the secret on an existing token row. The row id, label,
 * host, and connected-apps row identity stay the same — only the
 * hash changes. Callers handle UI display of the new raw token.
 */
export async function rotateHookToken(id: string, userId: string): Promise<{ raw: string; prefix: string } | null> {
  const existing = await prisma.hookToken.findFirst({
    where: { id, userId, revokedAt: null },
    select: { id: true },
  });
  if (!existing) return null;

  const raw = `${HOOK_TOKEN_PREFIX}${base64UrlRandom(HOOK_TOKEN_RAW_BYTES)}`;
  const prefix = raw.slice(0, TOKEN_PREFIX_DISPLAY_CHARS);

  await prisma.hookToken.update({
    where: { id },
    data: { tokenPrefix: prefix, tokenHash: hash(raw) },
  });
  return { raw, prefix };
}
