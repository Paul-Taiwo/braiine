import { describe, expect, it, beforeAll } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ensureTenant, prisma } from "@one-brain/ingest-service";
import type { Claims } from "@one-brain/contracts";
import { handleSetupCapture } from "./index.js";
import { HOOK_TOKEN_PREFIX, verifyHookToken } from "../hook-auth/index.js";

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
}, 30_000);

async function buildClaims(): Promise<Claims> {
  const tenantId = `setup-tenant-${randomUUID()}`;
  const userId = `setup-user-${randomUUID()}`;
  await ensureTenant(tenantId);
  await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
  return {
    sub: userId,
    tenant_id: tenantId,
    client_id: "test",
    scopes: ["brain.write"],
    roles: ["member"],
    iat: 0,
    exp: 0,
    jti: "test",
  };
}

const URLS = { mcpUrl: "https://mcp.test/mcp" };

describe("handleSetupCapture", () => {
  it("returns a usable hook token on first-time setup", async () => {
    const claims = await buildClaims();
    const out = await handleSetupCapture({ host: "claude-code" }, claims, URLS);

    expect(out.hookToken.startsWith(HOOK_TOKEN_PREFIX)).toBe(true);
    expect(out.hookTokenPrefix.startsWith(HOOK_TOKEN_PREFIX)).toBe(true);
    expect(out.replacedExisting).toBe(false);
    expect(out.mcpUrl).toBe(URLS.mcpUrl);
    expect(out.hookScript).toContain("HOOK_TOKEN");
    expect(out.hostConfig.path).toBe("~/.claude/settings.json");

    const verified = await verifyHookToken(out.hookToken);
    expect(verified?.userId).toBe(claims.sub);
    expect(verified?.tenantId).toBe(claims.tenant_id);
  });

  it("re-running setup for the same host rotates the token", async () => {
    const claims = await buildClaims();
    const first = await handleSetupCapture({ host: "codex" }, claims, URLS);
    const second = await handleSetupCapture({ host: "codex" }, claims, URLS);

    expect(second.hookToken).not.toBe(first.hookToken);
    expect(second.replacedExisting).toBe(true);
    expect(await verifyHookToken(first.hookToken)).toBeNull();
    expect(await verifyHookToken(second.hookToken)).not.toBeNull();
  });

  it("different hosts get separate tokens for the same user", async () => {
    const claims = await buildClaims();
    const claude = await handleSetupCapture({ host: "claude-code" }, claims, URLS);
    const cursor = await handleSetupCapture({ host: "cursor" }, claims, URLS);

    expect(claude.hookToken).not.toBe(cursor.hookToken);
    expect(claude.replacedExisting).toBe(false);
    expect(cursor.replacedExisting).toBe(false);
    expect(await verifyHookToken(claude.hookToken)).not.toBeNull();
    expect(await verifyHookToken(cursor.hookToken)).not.toBeNull();
  });

  it("includes a per-host credentials path so installs don't collide", async () => {
    const claims = await buildClaims();
    const out = await handleSetupCapture({ host: "windsurf" }, claims, URLS);
    expect(out.credentialsPath).toBe("$HOME/.config/onebrain/credentials-windsurf");
  });
});
