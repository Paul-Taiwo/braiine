import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { signClaims } from "@one-brain/auth-middleware";
import { ensureTenant, prisma } from "@one-brain/ingest-service";
import { issueHookToken } from "./hook-auth/index.js";
import { createHttpApp } from "./http.js";

const secret = "http-access-membership-test-secret";
const tenantId = `http-access-${randomUUID()}`;
const userId = randomUUID();
let server: Server;
let baseUrl: string;
let previousSecret: string | undefined;

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  await ensureTenant(tenantId);
  await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
  await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
  previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  server = await new Promise<Server>((resolve) => {
    const listener = createHttpApp().listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP test server has no TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.convention.deleteMany({ where: { tenantId } });
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
});

async function initialize(auth: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${auth}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "access-test", version: "1" } }
    }),
    signal: AbortSignal.timeout(5_000)
  });
}

describe("HTTP MCP membership revocation", () => {
  it("rejects a signed access JWT immediately after its login session is revoked", async () => {
    const sessionId = randomUUID();
    await prisma.refreshToken.create({
      data: {
        userId, tenantId, sessionId, tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    const jwt = signClaims({
      sub: userId, tenant_id: tenantId, session_id: sessionId,
      roles: ["owner"], scopes: ["brain.read"]
    }, secret, { expiresIn: "1h", jti: randomUUID() });

    expect((await initialize(jwt)).status).toBe(200);
    await prisma.refreshToken.updateMany({
      where: { userId, sessionId }, data: { revokedAt: new Date() }
    });
    expect((await initialize(jwt)).status).toBe(401);
    await prisma.refreshToken.create({
      data: {
        userId, tenantId, sessionId, tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    expect((await initialize(jwt)).status).toBe(401);
  });

  it("rejects the same signed JWT and hook token after workspace removal", async () => {
    const jwt = signClaims({
      sub: userId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"]
    }, secret, { expiresIn: "1h", jti: randomUUID() });
    const hook = await issueHookToken({ userId, tenantId, label: "revocation test", host: "codex" });

    expect((await initialize(jwt)).status).toBe(200);
    expect((await initialize(hook.raw)).status).toBe(200);

    await prisma.userTenantMembership.delete({ where: { userId_tenantId: { userId, tenantId } } });
    expect((await initialize(jwt)).status).toBe(401);
    expect((await initialize(hook.raw)).status).toBe(401);
  }, 20_000);
});
