import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { server } from "./server.js";
import { prisma } from "./db.js";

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
      jti: `jti-${randomUUID()}`,
      ...payload
    },
    TEST_JWT_SECRET
  );
}

const preparedTokens = new Set<string>();

async function testFetch(input: string, init?: RequestInit): Promise<Response> {
  const auth = new Headers(init?.headers).get("authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
  if (bearer && !preparedTokens.has(bearer)) {
    const claims = jwt.decode(bearer) as { sub?: string; tenant_id?: string; roles?: string[] } | null;
    if (claims?.sub && claims.tenant_id) {
      await prisma.tenant.upsert({ where: { id: claims.tenant_id },
        create: { id: claims.tenant_id, name: claims.tenant_id }, update: {} });
      await prisma.user.upsert({ where: { id: claims.sub },
        create: { id: claims.sub, email: `${claims.sub}@test.local` }, update: {} });
      await prisma.userTenantMembership.upsert({
        where: { userId_tenantId: { userId: claims.sub, tenantId: claims.tenant_id } },
        create: { userId: claims.sub, tenantId: claims.tenant_id,
          role: claims.roles?.[0] ?? "member" }, update: {}
      });
    }
    preparedTokens.add(bearer);
  }
  return globalThis.fetch(input, init);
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
  it("rejects a deleted owner's unexpired org-write token", async () => {
    const tenantId = `tenant-deleted-owner-${randomUUID()}`;
    const userId = `deleted-owner-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const bearer = token({ sub: userId, tenant_id: tenantId, roles: ["owner"] });
    const write = () => testFetch(`${baseUrl}/ingest/facts`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ id: `fact-${randomUUID()}`, tenantId,
        scope: { scopeType: "org", scopeId: tenantId }, key: "deleted.owner", valueJson: { value: "x" } }) });
    try {
      expect((await write()).status).toBe(201);
      await prisma.user.delete({ where: { id: userId } });
      expect((await write()).status).toBe(401);
    } finally {
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });
  it("rejects a member writing another actor's individual memory scope or the org scope", async () => {
    const tenantId = `tenant-memory-access-${randomUUID()}`;
    for (const scope of [
      { scopeType: "individual", scopeId: "other-user" },
      { scopeType: "org", scopeId: tenantId }
    ]) {
      const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token({ tenant_id: tenantId })}` },
        body: JSON.stringify({
          id: `evt-${randomUUID()}`, tenantId, eventType: "fact.created", scope,
          payloadJson: { id: `fact-${randomUUID()}`, key: "private.note", valueJson: { text: "secret" } },
          idempotencyKey: `idem-${randomUUID()}`
        })
      });
      expect(response.status).toBe(403);
    }
  });

  it("does not list another actor's individual memory event", async () => {
    const tenantId = `tenant-memory-read-${randomUUID()}`;
    const eventType = `note.private.${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    const write = await testFetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token({ sub: "writer-2", tenant_id: tenantId })}` },
      body: JSON.stringify({
        id: eventId, tenantId, eventType, payloadJson: { text: "private" },
        idempotencyKey: `idem-${randomUUID()}`
      })
    });
    expect(write.status).toBe(201);
    const read = await testFetch(`${baseUrl}/ingest/memory-events?tenantId=${tenantId}&eventType=${eventType}`, {
      headers: { authorization: `Bearer ${token({ sub: "reader-1", tenant_id: tenantId, scopes: ["brain.read"] })}` }
    });
    expect(read.status).toBe(200);
    expect((await read.json()) as { events: Array<{ id: string }> }).toMatchObject({ events: [] });
  });

  it("does not treat another actor's idempotency key as an authorized retry", async () => {
    const tenantId = `tenant-memory-key-${randomUUID()}`;
    const idempotencyKey = `idem-${randomUUID()}`;
    const write = (sub: string) => testFetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token({ sub, tenant_id: tenantId })}` },
      body: JSON.stringify({
        id: `evt-${randomUUID()}`, tenantId, eventType: "note.private",
        payloadJson: { text: "private" }, idempotencyKey
      })
    });
    expect((await write("writer-1")).status).toBe(201);
    const response = await write("writer-2");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "IDEMPOTENCY_CONFLICT" });
  });

  it("keeps direct HTTP writes in the authenticated actor's scope", async () => {
    const tenantId = `tenant-direct-scope-${randomUUID()}`;
    const memberToken = token({ tenant_id: tenantId });
    const payloads = [
      { route: "facts", data: { key: "private.note", valueJson: { text: "value" } } },
      { route: "decisions", data: { title: "Choose provider", status: "accepted" } },
      { route: "tasks", data: { title: "Review provider", status: "open" } }
    ];
    for (const { route, data } of payloads) {
      const response = await testFetch(`${baseUrl}/ingest/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ id: `${route}-${randomUUID()}`, tenantId, scope: { scopeType: "org", scopeId: tenantId }, ...data })
      });
      expect(response.status).toBe(403);
    }
    const id = `fact-${randomUUID()}`;
    const response = await testFetch(`${baseUrl}/ingest/facts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ id, tenantId, key: "private.note", valueJson: { text: "personal" } })
    });
    expect(response.status).toBe(201);
    const fact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id } } });
    expect(fact.scopeType).toBe("individual");
    expect(fact.scopeId).toBe("user-1");
    const stateVersion = async () => (await prisma.workingState.findUnique({
      where: { tenantId_scopeType_scopeId_stateKey: {
        tenantId, scopeType: "individual", scopeId: "user-1", stateKey: "last_event"
      } }, select: { version: true }
    }))?.version ?? 0n;
    expect(await stateVersion()).toBe(1n);
    const retry = await testFetch(`${baseUrl}/ingest/facts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ id, tenantId, key: "private.note", valueJson: { text: "personal" } })
    });
    expect(retry.status).toBe(201);
    expect(await stateVersion()).toBe(1n);
    const decisionId = `decision-${randomUUID()}`;
    const decisionBody = JSON.stringify({ id: decisionId, tenantId,
      title: "Choose provider", rationale: "Private rationale", status: "accepted" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const decisionResponse = await testFetch(`${baseUrl}/ingest/decisions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
        body: decisionBody
      });
      expect(decisionResponse.status).toBe(201);
      expect(await stateVersion()).toBe(2n);
    }
    const decisionAudit = await prisma.eventLog.findFirstOrThrow({
      where: { tenantId, sourceRef: `decision://${decisionId}` }, select: { payloadJson: true }
    });
    expect(JSON.stringify(decisionAudit.payloadJson)).not.toContain("Private rationale");
  });

  it("requires a fact revision on HTTP update and keeps its receipt stable", async () => {
    const tenantId = `tenant-fact-revision-${randomUUID()}`;
    const id = `fact-${randomUUID()}`;
    const bearer = token({ tenant_id: tenantId });
    const send = (body: Record<string, unknown>) => testFetch(`${baseUrl}/ingest/facts`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ id, tenantId, key: "review.rule", valueJson: { value: "first" }, ...body })
    });
    expect((await send({})).status).toBe(201);
    const missing = await send({ valueJson: { value: "second" } });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: "VERSION_CONFLICT" });
    const stale = await send({ valueJson: { value: "second" }, expectedRevision: 0 });
    expect(stale.status).toBe(409);
    const changed = await send({ valueJson: { value: "second" }, expectedRevision: 1, operationId: "change" });
    expect(changed.status).toBe(201);
    expect(await changed.json()).toMatchObject({ revision: 2, changed: true });
    const retry = await send({ valueJson: { value: "second" }, expectedRevision: 1, operationId: "change" });
    expect(await retry.json()).toMatchObject({ revision: 2, alreadyApplied: true });
  });

  it("uses current membership instead of a stale owner role on ingest writes", async () => {
    const tenantId = `tenant-ingest-role-${randomUUID()}`;
    const userId = `user-ingest-role-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: "Ingest role test" } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    const membership = await prisma.userTenantMembership.create({
      data: { userId, tenantId, role: "member" }
    });
    const bearer = token({ sub: userId, tenant_id: tenantId, roles: ["owner"] });
    const write = () => testFetch(`${baseUrl}/ingest/facts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({
        id: `fact-${randomUUID()}`, tenantId, scope: { scopeType: "org", scopeId: tenantId },
        key: "private.note", valueJson: { text: "blocked" }
      })
    });
    try {
      expect((await write()).status).toBe(403);
      await prisma.userTenantMembership.delete({ where: { id: membership.id } });
      expect((await write()).status).toBe(401);
    } finally {
      await prisma.userTenantMembership.deleteMany({ where: { userId, tenantId } });
      await prisma.user.delete({ where: { id: userId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("rejects a session-bound ingest token after logout", async () => {
    const tenantId = `tenant-ingest-session-${randomUUID()}`;
    const userId = `user-ingest-session-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: "Ingest session test" } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
    const refresh = await prisma.refreshToken.create({
      data: {
        userId, tenantId, sessionId, tokenHash: `hash-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    const bearer = token({ sub: userId, tenant_id: tenantId, roles: ["owner"], session_id: sessionId });
    const read = () => testFetch(`${baseUrl}/ingest/memory-events?tenantId=${tenantId}`, {
      headers: { authorization: `Bearer ${bearer}` }
    });
    try {
      expect((await read()).status).toBe(200);
      await prisma.refreshToken.update({ where: { id: refresh.id }, data: { revokedAt: new Date() } });
      expect((await read()).status).toBe(401);
    } finally {
      await prisma.refreshToken.deleteMany({ where: { userId } });
      await prisma.userTenantMembership.deleteMany({ where: { userId, tenantId } });
      await prisma.user.delete({ where: { id: userId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("rejects missing authorization header", async () => {
    const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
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
    const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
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
    const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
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
    const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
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
    const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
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

    const first = await testFetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    const second = await testFetch(`${baseUrl}/ingest/memory-events`, {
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

    await testFetch(`${baseUrl}/ingest/memory-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token({ scopes: ["brain.write"] })}`
      },
      body: JSON.stringify(writePayload)
    });

    const read = await testFetch(`${baseUrl}/ingest/memory-events?tenantId=tenant-api&eventType=event.query&limit=10`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token({ scopes: ["brain.read"] })}`
      }
    });

    expect(read.status).toBe(200);
    const body = (await read.json()) as { events: Array<{ id: string }> };
    expect(body.events.some((event) => event.id === writePayload.id)).toBe(true);
  });

  it("reports a partial decision projection as a conflict with a visible pending marker", async () => {
    const tenantId = `tenant-memory-http-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    const event = {
      id: `evt-${randomUUID()}`, tenantId, eventType: "decision.updated", actorId: "user-1",
      scope: { scopeType: "individual" as const, scopeId: "user-1" },
      payloadJson: { id: decisionId, title: "Old decision", status: "open" },
      idempotencyKey: `idem-${randomUUID()}`
    };
    await prisma.tenant.create({ data: { id: tenantId, name: "Memory event HTTP test" } });
    await prisma.memoryEvent.create({ data: {
      id: event.id, tenantId, eventType: event.eventType, actorId: event.actorId,
      scopeType: event.scope.scopeType, scopeId: event.scope.scopeId,
      payloadJson: event.payloadJson, idempotencyKey: event.idempotencyKey
    } });
    await prisma.decision.create({ data: {
      id: decisionId, tenantId, title: "Current decision", status: "accepted",
      scopeType: "individual", scopeId: "user-1"
    } });
    try {
      const authorization = `Bearer ${token({ tenant_id: tenantId })}`;
      const response = await testFetch(`${baseUrl}/ingest/memory-events`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify(event)
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "PROJECTION_UNCERTAIN" });

      const read = await testFetch(`${baseUrl}/ingest/memory-events?tenantId=${tenantId}&eventType=decision.updated`, {
        headers: { authorization }
      });
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ events: [{ id: event.id, projectedAt: null }] });
      expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: decisionId } } }))
        .toMatchObject({ title: "Current decision" });
    } finally {
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.memoryEvent.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("requires a revision for HTTP task updates and preserves committed retries", async () => {
    const taskId = `http-task-${randomUUID()}`;
    const endpoint = `${baseUrl}/ingest/tasks`;
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token({})}`
    };
    const base = { id: taskId, tenantId: "tenant-api", title: "Resume billing setup", status: "open" };
    const write = (body: Record<string, unknown>) => testFetch(endpoint, {
      method: "POST", headers, body: JSON.stringify(body)
    });

    try {
      const created = await write(base);
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ revision: 1, alreadyApplied: false });

      const completedWrite = { ...base, status: "done", expectedRevision: 1, operationId: `finish-${taskId}` };
      const completed = await write(completedWrite);
      expect(completed.status).toBe(201);
      expect(await completed.json()).toMatchObject({ revision: 2, alreadyApplied: false });

      const stale = await write({ ...base, operationId: `stale-${taskId}` });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: "VERSION_CONFLICT" });

      const retry = await write(completedWrite);
      expect(retry.status).toBe(201);
      expect(await retry.json()).toMatchObject({ alreadyApplied: true });
      expect(await prisma.task.findUniqueOrThrow({
        where: { tenantId_id: { tenantId: "tenant-api", id: taskId } }
      })).toMatchObject({ status: "done", revision: 2 });
    } finally {
      await prisma.taskOperation.deleteMany({ where: { tenantId: "tenant-api", taskId } });
      await prisma.vectorRecord.deleteMany({
        where: { tenantId: "tenant-api", sourceTable: "tasks", sourceId: taskId }
      });
      await prisma.task.deleteMany({ where: { tenantId: "tenant-api", id: taskId } });
    }
  });
});
