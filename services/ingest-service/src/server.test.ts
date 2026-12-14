import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { server } from "./server.js";

let baseUrl = "";

const TEST_JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";

function token(payload: Record<string, unknown>): string {
  return jwt.sign(
    {
      sub: "user-1",
      tenant_id: "tenant-api",
      roles: ["member"],
      scopes: ["brain.write", "brain.read"],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: `jti-${Date.now()}`,
      ...payload
    },
    TEST_JWT_SECRET
  );
}

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind server");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe("ingest auth + tenant enforcement", () => {
  it("rejects missing authorization header", async () => {
    const response = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "evt-missing-auth",
        tenantId: "tenant-api",
        eventType: "event",
        payloadJson: {},
        idempotencyKey: "k-missing-auth"
      })
    });

    expect(response.status).toBe(401);
  });

  it("rejects invalid token", async () => {
    const response = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer bad" },
      body: JSON.stringify({
        id: "evt-bad",
        tenantId: "tenant-api",
        eventType: "event",
        payloadJson: {},
        idempotencyKey: "k-bad"
      })
    });

    expect(response.status).toBe(401);
  });

  it("rejects tenant mismatch", async () => {
    const response = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token({ tenant_id: "another-tenant" })}`
      },
      body: JSON.stringify({
        id: "evt-mismatch",
        tenantId: "tenant-api",
        eventType: "event",
        payloadJson: {},
        idempotencyKey: "k-mismatch"
      })
    });

    expect(response.status).toBe(403);
  });

  it("rejects missing write scope", async () => {
    const response = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token({ scopes: ["brain.read"] })}`
      },
      body: JSON.stringify({
        id: "evt-scope",
        tenantId: "tenant-api",
        eventType: "event",
        payloadJson: {},
        idempotencyKey: "k-scope"
      })
    });

    expect(response.status).toBe(403);
  });

  it("rejects malformed payload", async () => {
    const response = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token({})}`
      },
      body: JSON.stringify({
        id: "evt-malformed",
        tenantId: "tenant-api",
        payloadJson: {},
        idempotencyKey: "k-malformed"
      })
    });

    expect(response.status).toBe(400);
  });

  it("returns idempotent success on duplicate retries", async () => {
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token({})}`
    };

    const payload = {
      id: `evt-retry-${Date.now()}`,
      tenantId: "tenant-api",
      eventType: "event",
      payloadJson: { attempt: 1 },
      idempotencyKey: `idem-retry-${Date.now()}`
    };

    const first = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    const second = await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, id: `${payload.id}-changed` })
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { inserted: boolean; id: string };
    expect(secondBody.inserted).toBe(false);
    expect(secondBody.id).toBe(payload.id);
  });

  it("supports query reads with read scope", async () => {
    const writePayload = {
      id: `evt-query-${Date.now()}`,
      tenantId: "tenant-api",
      eventType: "event.query",
      payloadJson: { note: "for read path" },
      idempotencyKey: `idem-query-${Date.now()}`
    };

    await fetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token({ scopes: ["brain.write"] })}`
      },
      body: JSON.stringify(writePayload)
    });

    const read = await fetch(`${baseUrl}/ingest/memory-events?tenantId=tenant-api&eventType=event.query&limit=10`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token({ scopes: ["brain.read"] })}`
      }
    });

    expect(read.status).toBe(200);
    const body = (await read.json()) as { events: Array<{ id: string }> };
    expect(body.events.some((event) => event.id === writePayload.id)).toBe(true);
  });
});
