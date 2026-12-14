import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import {
  ConnectorAuthError,
  FakeAdapter,
  clearAdapters,
  decrypt,
  encrypt,
  registerAdapter,
  type ConnectorCredentials
} from "@one-brain/connectors";
import { loadConnectionCredentials } from "./connector-credentials.js";

class RefreshingAdapter extends FakeAdapter {
  override readonly kind = "fake-refresh";
  refreshCalls = 0;
  rejectRefresh = false;

  async refreshCredentials(creds: ConnectorCredentials): Promise<ConnectorCredentials> {
    this.refreshCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.rejectRefresh) throw new ConnectorAuthError("refresh token revoked");
    return { accessToken: `fresh-${this.refreshCalls}`, refreshToken: `${creds.refreshToken}-next`,
      expiresAt: Date.now() + 3600_000 };
  }
}

const adapter = new RefreshingAdapter();
const tenantIds: string[] = [];

async function makeConnection(credentials: ConnectorCredentials): Promise<string> {
  const tenantId = `cred-${randomUUID().slice(0, 8)}`;
  tenantIds.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
  const id = `conn_${randomUUID().slice(0, 8)}`;
  await prisma.connection.create({
    data: { id, tenantId, kind: adapter.kind, credentialsEncrypted: encrypt(JSON.stringify(credentials)), createdBy: "u1" }
  });
  return id;
}

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? "a".repeat(64);
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  clearAdapters();
  registerAdapter(adapter);
});

beforeEach(() => {
  adapter.refreshCalls = 0;
  adapter.rejectRefresh = false;
});

afterAll(async () => {
  await prisma.connection.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
});

describe("loadConnectionCredentials", () => {
  it("returns stored credentials untouched while they are still valid", async () => {
    const id = await makeConnection({ accessToken: "live", refreshToken: "r0", expiresAt: Date.now() + 3600_000 });
    const creds = await loadConnectionCredentials(id);
    expect(creds.accessToken).toBe("live");
    expect(adapter.refreshCalls).toBe(0);
  });

  it("refreshes an expiring token once when two syncs ask at the same time, and stores the result", async () => {
    const id = await makeConnection({ accessToken: "stale", refreshToken: "r0", expiresAt: Date.now() + 60_000 });
    const [first, second] = await Promise.all([loadConnectionCredentials(id), loadConnectionCredentials(id)]);
    expect(adapter.refreshCalls).toBe(1);
    expect(first.accessToken).toBe("fresh-1");
    expect(second.accessToken).toBe("fresh-1");
    const row = await prisma.connection.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(decrypt(row.credentialsEncrypted))).toMatchObject({ accessToken: "fresh-1", refreshToken: "r0-next" });
  });

  it("marks the connection as needing re-authentication when the provider rejects the refresh", async () => {
    const id = await makeConnection({ accessToken: "stale", refreshToken: "r0", expiresAt: Date.now() - 1000 });
    adapter.rejectRefresh = true;
    await expect(loadConnectionCredentials(id)).rejects.toBeInstanceOf(ConnectorAuthError);
    const row = await prisma.connection.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("auth_error");
  });
});
