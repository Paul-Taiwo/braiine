import { describe, expect, it, beforeAll } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ensureTenant, prisma } from "@one-brain/ingest-service";
import {
  issueHookToken,
  rotateHookToken,
  verifyHookToken,
  isHookToken,
  revokeHookToken,
  HOOK_TOKEN_PREFIX,
  hookTokenIdOf,
  toClaims,
} from "./index.js";

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain",
    },
  });
});

async function setupUserAndTenant(): Promise<{ userId: string; tenantId: string }> {
  const tenantId = `hook-tenant-${randomUUID()}`;
  const userId = `hook-user-${randomUUID()}`;
  await ensureTenant(tenantId);
  await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
  return { userId, tenantId };
}

describe("hook-auth", () => {
  it("isHookToken cheaply rejects non-hook tokens", () => {
    expect(isHookToken(undefined)).toBe(false);
    expect(isHookToken("Bearer eyJabc.def.ghi")).toBe(false);
    expect(isHookToken("Bearer obh_anything")).toBe(true);
    expect(isHookToken(`Bearer ${HOOK_TOKEN_PREFIX}abc`)).toBe(true);
    expect(isHookToken("obh_anything-without-Bearer-prefix")).toBe(true);
  });

  it("issue → verify round-trips and attaches the right user/tenant", async () => {
    const { userId, tenantId } = await setupUserAndTenant();
    const issued = await issueHookToken({ userId, tenantId, label: "test", host: "claude-code" });
    expect(issued.raw.startsWith(HOOK_TOKEN_PREFIX)).toBe(true);
    expect(issued.reused).toBe(false);
    expect(issued.prefix.length).toBe(12);

    const verified = await verifyHookToken(`Bearer ${issued.raw}`);
    expect(verified).not.toBeNull();
    expect(verified?.userId).toBe(userId);
    expect(verified?.tenantId).toBe(tenantId);
    expect(verified?.scopes).toContain("brain.capture");
  });

  it("issue is idempotent on (user, tenant, host)", async () => {
    const { userId, tenantId } = await setupUserAndTenant();
    const first = await issueHookToken({ userId, tenantId, label: "test", host: "codex" });
    const second = await issueHookToken({ userId, tenantId, label: "test", host: "codex" });
    expect(second.reused).toBe(true);
    expect(second.id).toBe(first.id);
    expect(second.prefix).toBe(first.prefix);
    expect(second.raw).toBe(""); // raw never returned on reuse
  });

  it("different hosts produce different tokens for the same user", async () => {
    const { userId, tenantId } = await setupUserAndTenant();
    const claudeCode = await issueHookToken({ userId, tenantId, label: "claude-code", host: "claude-code" });
    const cursor = await issueHookToken({ userId, tenantId, label: "cursor", host: "cursor" });
    expect(claudeCode.id).not.toBe(cursor.id);
    expect(claudeCode.raw).not.toBe(cursor.raw);
  });

  it("revoked tokens fail verification", async () => {
    const { userId, tenantId } = await setupUserAndTenant();
    const issued = await issueHookToken({ userId, tenantId, label: "test", host: "windsurf" });
    expect(await verifyHookToken(issued.raw)).not.toBeNull();

    const result = await revokeHookToken(issued.id, userId);
    expect(result.ok).toBe(true);

    const after = await verifyHookToken(issued.raw);
    expect(after).toBeNull();
  });

  it("rotating issues a new secret for the same row id", async () => {
    const { userId, tenantId } = await setupUserAndTenant();
    const issued = await issueHookToken({ userId, tenantId, label: "test", host: "gemini-cli" });
    const original = issued.raw;

    const rotated = await rotateHookToken(issued.id, userId);
    expect(rotated).not.toBeNull();
    expect(rotated?.raw).not.toBe(original);
    expect(rotated?.raw.startsWith(HOOK_TOKEN_PREFIX)).toBe(true);

    expect(await verifyHookToken(original)).toBeNull();
    expect(await verifyHookToken(rotated!.raw)).not.toBeNull();
  });

  it("hookTokenIdOf reads the token id only from hook claims", () => {
    const claims = toClaims({ id: "token-1", userId: "user-1", tenantId: "tenant-1", personalTenantId: null, scopes: [] });
    expect(hookTokenIdOf(claims)).toBe("token-1");
    expect(hookTokenIdOf({ ...claims, client_id: undefined })).toBeNull();
    expect(hookTokenIdOf({ ...claims, client_id: "claude-code" })).toBeNull();
  });

  it("a stranger cannot revoke another user's token", async () => {
    const a = await setupUserAndTenant();
    const b = await setupUserAndTenant();
    const issued = await issueHookToken({ userId: a.userId, tenantId: a.tenantId, label: "test", host: "factory" });

    const result = await revokeHookToken(issued.id, b.userId);
    expect(result.ok).toBe(false);

    expect(await verifyHookToken(issued.raw)).not.toBeNull();
  });
});
