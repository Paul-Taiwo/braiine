import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";
import { deterministicEmbedding, toVectorLiteral } from "@one-brain/embeddings";
import { commit, prepare, writeDecisionForPrincipal, writeTaskForPrincipal,
  drainVectorOutbox, queueReembedAll, requeueDeadVectorJobs, resolveConnectionPrincipal, withContinuityClock,
  prepareTransfer, commitTransfer, upsertFactForPrincipal } from "./index.js";
import { retireConnectorDocumentClaims } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

async function fixture(run: (tenantId: string, userId: string) => Promise<void>) {
  const suffix = randomUUID();
  const tenantId = `vector-outbox-${suffix}`;
  const userId = `vector-user-${suffix}`;
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
  await prisma.user.create({ data: { id: userId, email: `${suffix}@example.test` } });
  await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
  try {
    await run(tenantId, userId);
  } finally {
    await prisma.vectorRecord.deleteMany({ where: { tenantId } });
    await prisma.fact.deleteMany({ where: { tenantId } });
    await prisma.decision.deleteMany({ where: { tenantId } });
    await prisma.task.deleteMany({ where: { tenantId } });
    await prisma.commitment.deleteMany({ where: { tenantId } });
    await prisma.connection.deleteMany({ where: { tenantId } });
    await prisma.eventLog.deleteMany({ where: { tenantId } });
    await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
    await prisma.workingState.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.user.delete({ where: { id: userId } });
  }
}

async function holdFactRow(tenantId: string, id: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let ready!: (pid: number) => void;
  const pidReady = new Promise<number>((resolve) => { ready = resolve; });
  const done = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM facts WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
    const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    ready(row!.pid);
    await released;
  }, { timeout: 30_000 });
  const pid = await Promise.race([pidReady, done.then(() => { throw new Error("The lock holder ended early"); })]);
  return { pid, release, done };
}

async function waitForBlockedBy(pid: number): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [waiter] = await prisma.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiter) return waiter.pid;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Nothing waited on the held lock");
}

describe("revision-keyed vector outbox", () => {
  it("drains 200 pending vectors in four embedding requests", async () => fixture(async (tenantId, userId) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const ids = Array.from({ length: 200 }, () => `task-${randomUUID()}`);
    for (const id of ids) {
      await writeTaskForPrincipal({ id, tenantId, title: `Batch task ${id}`,
        status: "open", scope }, { kind: "user", userId });
    }
    let embeddingCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk.toString();
      const input = JSON.parse(body) as { input: string | string[] };
      const texts = Array.isArray(input.input) ? input.input : [input.input];
      embeddingCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 300));
      inFlight -= 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", model: "text-embedding-3-small",
        data: texts.map((text, index) => {
          const vector = deterministicEmbedding(text);
          const bytes = Buffer.alloc(vector.length * 4);
          vector.forEach((value, position) => bytes.writeFloatLE(value, position * 4));
          return { object: "embedding", index, embedding: bytes.toString("base64") };
        }),
        usage: { prompt_tokens: 0, total_tokens: 0 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const prior = { provider: process.env.EMBEDDING_PROVIDER, key: process.env.OPENAI_API_KEY,
      baseUrl: process.env.OPENAI_BASE_URL };
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      const started = performance.now();
      const result = await drainVectorOutbox({ tenantId });
      const durationMs = performance.now() - started;
      if (result.failed > 0) {
        const failed = await prisma.continuityOutbox.findFirst({ where: { tenantId,
          queueName: "vector-index", lastError: { not: null } } });
        throw new Error(failed?.lastError ?? "Vector jobs failed without an error");
      }
      expect(result).toEqual({ processed: 200, failed: 0 });
      expect(embeddingCalls).toBeLessThanOrEqual(Math.ceil(ids.length / 64));
      expect(maxInFlight).toBeGreaterThan(1);
      expect(durationMs).toBeLessThan(5_000);
      expect(await prisma.vectorRecord.count({ where: { tenantId,
        sourceTable: "tasks", sourceId: { in: ids } } })).toBe(200);
    } finally {
      if (prior.provider === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = prior.provider;
      if (prior.key === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prior.key;
      if (prior.baseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prior.baseUrl;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }), 90_000);
  it("isolates one rejected input while indexing the rest of its batch", async () => fixture(async (tenantId, userId) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const ids = Array.from({ length: 4 }, () => `task-${randomUUID()}`);
    for (const [index, id] of ids.entries()) {
      await writeTaskForPrincipal({ id, tenantId, title: index === 2 ? "poison input" : `Healthy ${id}`,
        status: "open", scope }, { kind: "user", userId });
    }
    let embeddingCalls = 0;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk.toString();
      const input = JSON.parse(body) as { input: string[] };
      embeddingCalls += 1;
      if (input.input.some((text) => text.includes("poison"))) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Input rejected", type: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", model: "text-embedding-3-small",
        data: input.input.map((text, index) => {
          const vector = deterministicEmbedding(text);
          const bytes = Buffer.alloc(vector.length * 4);
          vector.forEach((value, position) => bytes.writeFloatLE(value, position * 4));
          return { object: "embedding", index, embedding: bytes.toString("base64") };
        }), usage: { prompt_tokens: 0, total_tokens: 0 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const prior = { provider: process.env.EMBEDDING_PROVIDER, key: process.env.OPENAI_API_KEY,
      baseUrl: process.env.OPENAI_BASE_URL };
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      expect(await drainVectorOutbox({ tenantId })).toEqual({ processed: 3, failed: 1 });
      expect(embeddingCalls).toBeGreaterThan(1);
      expect(await prisma.vectorRecord.count({ where: { tenantId,
        sourceTable: "tasks", sourceId: { in: ids } } })).toBe(3);
      const failed = await prisma.continuityOutbox.findUniqueOrThrow({
        where: { tenantId_queueName_jobKey: { tenantId, queueName: "vector-index",
          jobKey: `task:${ids[2]}:1` } } });
      expect(failed).toMatchObject({ status: "pending", attempts: 1 });
    } finally {
      if (prior.provider === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = prior.provider;
      if (prior.key === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prior.key;
      if (prior.baseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prior.baseUrl;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }));
  it("claims each job once across concurrent drainers", async () => fixture(async (tenantId, userId) => {
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const ids = Array.from({ length: 16 }, () => `task-${randomUUID()}`);
    for (const id of ids) {
      await writeTaskForPrincipal({ id, tenantId, title: `Concurrent ${id}`,
        status: "open", scope }, { kind: "user", userId });
    }
    const results = await Promise.all([
      drainVectorOutbox({ tenantId }), drainVectorOutbox({ tenantId })
    ]);
    expect(results.reduce((count, result) => count + result.processed, 0)).toBe(16);
    expect(results.reduce((count, result) => count + result.failed, 0)).toBe(0);
    expect(await prisma.vectorRecord.count({ where: { tenantId,
      sourceTable: "tasks", sourceId: { in: ids } } })).toBe(16);
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index",
      attempts: 1, status: "sent" } })).toBe(16);
  }));
  it("does not call the embedding provider during direct record writes", async () => fixture(async (tenantId, userId) => {
    const priorProvider = process.env.EMBEDDING_PROVIDER;
    const priorKey = process.env.OPENAI_API_KEY;
    process.env.EMBEDDING_PROVIDER = "openai";
    delete process.env.OPENAI_API_KEY;
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    try {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: { id: `fact-${randomUUID()}`, tenantId, key: "speed.no-embed",
          valueJson: { value: "yes" }, scope } }));
      await writeDecisionForPrincipal({ id: `decision-${randomUUID()}`, tenantId,
        title: "No synchronous embedding", status: "accepted", scope }, principal);
      await writeTaskForPrincipal({ id: `task-${randomUUID()}`, tenantId,
        title: "No synchronous embedding", status: "open", scope }, principal);
    } finally {
      if (priorProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = priorProvider;
      if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = priorKey;
    }
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index" } })).toBe(3);
  }));
  it.each(["fact", "decision", "task"] as const)("commits a %s without embedding and drains its vector", async (kind) => fixture(async (tenantId, userId) => {
    const id = `${kind}-${randomUUID()}`;
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    if (kind === "fact") {
      await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
        fact: { id, tenantId, key: "speed.guard", valueJson: { value: "first" }, scope } }));
    } else if (kind === "decision") {
      await writeDecisionForPrincipal({ id, tenantId, title: "Speed decision", rationale: "Ship async vectors",
        status: "accepted", scope }, principal);
    } else {
      await writeTaskForPrincipal({ id, tenantId, title: "Ship async vectors", status: "open", scope }, principal);
    }
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } })).toBe(0);
    const jobs = await prisma.continuityOutbox.findMany({ where: { tenantId, queueName: "vector-index" } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.jobKey).toBe(`${kind}:${id}:1`);
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } })).toBe(1);
  }));

  it("skips a stale revision after a newer fact write", async () => fixture(async (tenantId, userId) => {
    const id = `fact-${randomUUID()}`;
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const base = { id, tenantId, key: "speed.stale", scope };
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...base, valueJson: { value: "old" } } }));
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { ...base, valueJson: { value: "new" } } }));
    await drainVectorOutbox({ tenantId, maxJobs: 1 });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
    await drainVectorOutbox({ tenantId });
    const vector = await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceTable: "facts", sourceId: id } });
    expect(vector.chunkText).toContain("new");
    expect(vector.chunkText).not.toContain("old");
  }));

  it("removes an old fact vector in the update transaction before queuing the new one", async () => fixture(async (tenantId, userId) => {
    const id = `fact-${randomUUID()}`;
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const base = { id, tenantId, key: "speed.replace", scope };
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { ...base, valueJson: { value: "old" } } }));
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(1);
    await commit(await prepare({ kind: "fact.update", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { ...base, valueJson: { value: "new" } } }));
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: id } })).toBe(0);
    await drainVectorOutbox({ tenantId });
    expect((await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId,
      sourceTable: "facts", sourceId: id } })).chunkText).toContain("new");
  }));

  it.each(["decision", "task"] as const)("removes an old %s vector before queuing a changed revision", async (kind) => fixture(async (tenantId, userId) => {
    const id = `${kind}-${randomUUID()}`;
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    if (kind === "decision") {
      await writeDecisionForPrincipal({ id, tenantId, title: "Initial choice", rationale: "old",
        status: "accepted", scope }, principal);
    } else {
      await writeTaskForPrincipal({ id, tenantId, title: "Initial task", status: "open", scope }, principal);
    }
    await drainVectorOutbox({ tenantId });
    if (kind === "decision") {
      await writeDecisionForPrincipal({ id, tenantId, title: "Updated choice", rationale: "new",
        status: "accepted", scope, expectedRevision: 1 }, principal);
    } else {
      await writeTaskForPrincipal({ id, tenantId, title: "Updated task", status: "open",
        scope, expectedRevision: 1 }, principal);
    }
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: `${kind}s`, sourceId: id } })).toBe(0);
    await drainVectorOutbox({ tenantId });
    expect((await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId,
      sourceTable: `${kind}s`, sourceId: id } })).chunkText).toContain("Updated");
  }));

  it("flags near-identical different-key facts without retiring either fact", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "support.alpha", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "support.beta", valueJson, scope } }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } })).validUntil).toBeNull();
    await drainVectorOutbox({ tenantId });
    const first = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } });
    const second = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: secondId } } });
    expect(first.validUntil).toBeNull();
    expect(second.validUntil).toBeNull();
    expect(second.supersedesFactId).toBeNull();
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
      sourceId: firstId } })).toBe(1);
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
      sourceId: secondId } })).toBe(1);
    const pairs = await prisma.$queryRaw<Array<{ fact_id: string; candidate_fact_id: string;
      status: string; similarity: number }>>`
      SELECT fact_id, candidate_fact_id, status, similarity FROM fact_possible_duplicates
      WHERE tenant_id = ${tenantId}`;
    expect(pairs).toHaveLength(1);
    expect([pairs[0]?.fact_id, pairs[0]?.candidate_fact_id].sort()).toEqual([firstId, secondId].sort());
    expect(pairs[0]).toMatchObject({ status: "open" });
    expect(pairs[0]!.similarity).toBeGreaterThanOrEqual(0.92);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.fact_possible_duplicate_detected" } })).toBe(1);
  }));

  it("flags a pair indexed concurrently in one drain with one scope bump", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const ids = [`fact-${randomUUID()}`, `fact-${randomUUID()}`];
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    for (const [index, id] of ids.entries()) {
      await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
        fact: { id, tenantId, key: `support.concurrent.${index}`, valueJson, scope } }));
    }
    const before = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
    expect(await drainVectorOutbox({ tenantId })).toEqual({ processed: 2, failed: 0 });
    const pairs = await prisma.factPossibleDuplicate.findMany({ where: { tenantId, status: "open" } });
    expect(pairs).toHaveLength(1);
    expect([pairs[0]?.factId, pairs[0]?.candidateFactId].sort()).toEqual([...ids].sort());
    const after = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
      scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
    expect(after.version - before.version).toBe(1n);
  }));

  it("finds every pair in either three-fact job order and does not bump on a second drain", async () => {
    for (const order of [[0, 1, 2], [2, 1, 0]]) {
      await fixture(async (tenantId, userId) => {
        const principal = { kind: "user" as const, userId };
        const scope = { scopeType: "org" as const, scopeId: tenantId };
        const ids = Array.from({ length: 3 }, () => `fact-${randomUUID()}`);
        const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
        for (const index of order) {
          await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
            fact: { id: ids[index]!, tenantId, key: `support.order.${index}`, valueJson, scope } }));
        }
        const before = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
          scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
        expect(await drainVectorOutbox({ tenantId })).toEqual({ processed: 3, failed: 0 });
        const pairs = await prisma.factPossibleDuplicate.findMany({ where: { tenantId, status: "open" } });
        expect(pairs).toHaveLength(3);
        expect(new Set(pairs.flatMap((pair) => [pair.factId, pair.candidateFactId]))).toEqual(new Set(ids));
        const after = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
          scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
        expect(after.version - before.version).toBe(2n);
        expect(await prisma.eventLog.count({ where: { tenantId,
          eventType: "knowledge.fact_possible_duplicate_detected" } })).toBe(3);
        const pairEvents = await prisma.eventLog.findMany({ where: { tenantId,
          eventType: "knowledge.fact_possible_duplicate_detected" }, select: { operationKey: true } });
        expect(new Set(pairEvents.map((event) => event.operationKey)).size).toBe(2);
        expect(await prisma.workingStateRevision.count({ where: { tenantId,
          operationKey: { in: pairEvents.map((event) => event.operationKey!) } } })).toBe(2);
        expect(await drainVectorOutbox({ tenantId })).toEqual({ processed: 0, failed: 0 });
        const settled = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
          scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
        expect(settled.version).toBe(after.version);
        expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "open" } })).toBe(3);
      });
    }
  });

  it("does not let an older delayed similarity job supersede a later write", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "support.alpha", valueJson, scope } }));
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "support.beta", valueJson, scope } }));
    await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
      tenantId, queueName: "vector-index", jobKey: `fact:${firstId}:1` } },
    data: { availableAt: new Date(Date.now() + 60_000) } });
    await drainVectorOutbox({ tenantId });
    await prisma.continuityOutbox.update({ where: { tenantId_queueName_jobKey: {
      tenantId, queueName: "vector-index", jobKey: `fact:${firstId}:1` } },
    data: { availableAt: new Date(0) } });
    await drainVectorOutbox({ tenantId });
    const first = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } });
    const second = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: secondId } } });
    expect(first.validUntil).toBeNull();
    expect(second.validUntil).toBeNull();
    expect(await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM fact_possible_duplicates WHERE tenant_id = ${tenantId} AND status = 'open'`).toHaveLength(1);
  }));

  it("dismisses a possible duplicate with an audited, replayable receipt", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "support.first", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "support.second", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    const pairs = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM fact_possible_duplicates WHERE tenant_id = ${tenantId} AND status = 'open'`;
    expect(pairs).toHaveLength(1);
    const dismiss = (await import("./index.js") as unknown as { dismissPossibleDuplicate: (
      input: { tenantId: string; pairId: string; operationKey: string; principal: typeof principal }
    ) => Promise<{ changed: boolean; alreadyApplied: boolean }> }).dismissPossibleDuplicate;
    const input = { tenantId, pairId: pairs[0]!.id, operationKey: randomUUID(), principal };
    expect(await dismiss(input)).toMatchObject({ changed: true, alreadyApplied: false });
    expect(await dismiss(input)).toMatchObject({ changed: true, alreadyApplied: true });
    expect(await prisma.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM fact_possible_duplicates WHERE id = ${input.pairId}`).toEqual([{ status: "dismissed" }]);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.fact_possible_duplicate_dismissed" } })).toBe(1);
  }));

  it("resolves a possible duplicate through explicit supersession", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "support.first", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "support.second", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      expectedRevision: 1, fact: { id: secondId, tenantId, key: "support.second", valueJson,
        supersedesFactId: firstId, scope } }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } })).validUntil).not.toBeNull();
    expect(await prisma.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM fact_possible_duplicates WHERE tenant_id = ${tenantId}`).toEqual([{ status: "superseded" }]);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.fact_possible_duplicate_superseded" } })).toBe(1);
  }));

  it("allows a fact transfer and closes its open possible duplicate", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-${randomUUID()}`;
    const secondId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "support.first", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "support.second", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: secondId, toScope: { scopeType: "individual", scopeId: userId },
      expectedRevision: 1, operationKey: randomUUID(), principal }));
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: secondId } } })).scopeType).toBe("individual");
    expect(await prisma.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM fact_possible_duplicates WHERE tenant_id = ${tenantId}`).toEqual([{ status: "closed" }]);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.fact_possible_duplicate_closed" } })).toBe(1);
  }));

  it("does not index a superseded fact again when it moves", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const oldId = `fact-${randomUUID()}`;
    const newId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: oldId, tenantId, key: "pricing.tier", valueJson: { value: "old" }, scope } }));
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: newId, tenantId, key: "pricing.tier", valueJson: { value: "new" }, scope } }));
    await commit(await prepare({ kind: "fact.delete", tenantId, factId: newId, expectedRevision: 1,
      operationKey: randomUUID(), principal }));
    await drainVectorOutbox({ tenantId });
    const superseded = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: oldId } } });
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: oldId, toScope: { scopeType: "individual", scopeId: userId },
      expectedRevision: superseded.revision, operationKey: randomUUID(), principal }));
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts", sourceId: oldId } })).toBe(0);
  }));

  for (const kind of ["fact.archive", "fact.delete"] as const) {
    it(`closes an open possible duplicate when a fact is ${kind}`, async () => fixture(async (tenantId, userId) => {
      const principal = { kind: "user" as const, userId };
      const scope = { scopeType: "org" as const, scopeId: tenantId };
      const firstId = `fact-${randomUUID()}`;
      const secondId = `fact-${randomUUID()}`;
      const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
      await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
        fact: { id: firstId, tenantId, key: "support.first", valueJson, scope } }));
      await drainVectorOutbox({ tenantId });
      await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
        fact: { id: secondId, tenantId, key: "support.second", valueJson, scope } }));
      await drainVectorOutbox({ tenantId });
      expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "open" } })).toBe(1);
      await commit(await prepare({ kind, operationKey: randomUUID(), principal,
        tenantId, factId: secondId, expectedRevision: 1 }));
      expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "open" } })).toBe(0);
      expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "closed" } })).toBe(1);
      expect(await prisma.eventLog.count({ where: { tenantId,
        eventType: "knowledge.fact_possible_duplicate_closed" } })).toBe(1);
    }));
  }

  it("does not let a connection similarity job supersede a human fact", async () => fixture(async (tenantId, userId) => {
    const human = { kind: "user" as const, userId };
    const connection = await prisma.connection.create({ data: { id: `connection-${randomUUID()}`,
      tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: userId } });
    const connector = await resolveConnectionPrincipal(tenantId, connection.id);
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const humanId = `fact-${randomUUID()}`;
    const connectorId = `fact-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal: human,
      fact: { id: humanId, tenantId, key: "support.alpha", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal: connector,
      fact: { id: connectorId, tenantId, key: "support.beta", valueJson,
        sourceRef: "source://fake/doc", scope } }));
    await drainVectorOutbox({ tenantId });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: humanId } } })).validUntil).toBeNull();
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: connectorId } } })).validUntil).toBeNull();
  }));

  it("closes an open possible duplicate when a connector retires a fact", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const connection = await prisma.connection.create({ data: { id: `connection-${randomUUID()}`,
      tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: userId } });
    const connector = await resolveConnectionPrincipal(tenantId, connection.id);
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: `human-${randomUUID()}`, tenantId, key: "support.human", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    const connectorId = `connector-${randomUUID()}`;
    const sourceRef = "source://fake/possible-duplicate";
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal: connector,
      fact: { id: connectorId, tenantId, key: "support.connector", valueJson, scope, sourceRef } }));
    await drainVectorOutbox({ tenantId });
    expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "open" } })).toBe(1);
    await prisma.$transaction((tx) => retireConnectorDocumentClaims(tx, { tenantId,
      connectionId: connection.id, sourceRef,
      keep: { facts: [], decisions: [], tasks: [], conventions: [] }, operationKey: randomUUID() }));
    expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "open" } })).toBe(0);
    expect(await prisma.factPossibleDuplicate.count({ where: { tenantId, status: "closed" } })).toBe(1);
    expect(await prisma.eventLog.count({ where: { tenantId,
      eventType: "knowledge.fact_possible_duplicate_closed" } })).toBe(1);
  }));

  it("does not vectorize an archived revision and caps embedding failures at five attempts", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const archivedId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { id: archivedId, tenantId, key: "speed.archived", valueJson: { value: "old" }, scope } }));
    await commit(await prepare({ kind: "fact.archive", operationKey: randomUUID(), principal,
      tenantId, factId: archivedId, expectedRevision: 1 }));
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId, sourceTable: "facts",
      sourceId: archivedId } })).toBe(0);
    const failingId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { id: failingId, tenantId, key: "speed.retry", valueJson: { value: "retry" }, scope } }));
    const priorProvider = process.env.EMBEDDING_PROVIDER;
    const priorKey = process.env.OPENAI_API_KEY;
    process.env.EMBEDDING_PROVIDER = "openai";
    delete process.env.OPENAI_API_KEY;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const time = new Date(Date.now() + (attempt + 1) * 60_000);
        await withContinuityClock(() => time, () => drainVectorOutbox({ tenantId }));
      }
    } finally {
      if (priorProvider === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = priorProvider;
      if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = priorKey;
    }
    expect(await prisma.continuityOutbox.findUniqueOrThrow({ where: { tenantId_queueName_jobKey: {
      tenantId, queueName: "vector-index", jobKey: `fact:${failingId}:1` } } }))
      .toMatchObject({ status: "dead", attempts: 5 });
  }));

  it("queues a second job for a record whose first job is already sent", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { id: `fact-${randomUUID()}`, tenantId, key: "reembed.sent", valueJson: { value: "x" }, scope } }));
    await drainVectorOutbox({ tenantId });
    expect(await queueReembedAll({ tenantId, generation: 1 })).toEqual({ queued: 1 });
    expect(await prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index" } })).toBe(2);
  }));

  it("replaces the stored vector on a re-embed", async () => fixture(async (tenantId, userId) => {
    const id = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(),
      principal: { kind: "user", userId },
      fact: { id, tenantId, key: "reembed.replace", valueJson: { value: "x" },
        scope: { scopeType: "org", scopeId: tenantId } } }));
    await drainVectorOutbox({ tenantId });
    const original = await prisma.vectorRecord.findFirstOrThrow({ where: { tenantId, sourceId: id } });
    const zeros = toVectorLiteral(new Array<number>(deterministicEmbedding("x").length).fill(0));
    await prisma.$executeRaw`UPDATE vector_records SET embedding = ${zeros}::vector
      WHERE tenant_id = ${tenantId} AND source_id = ${id}`;
    await queueReembedAll({ tenantId, generation: 1 });
    await drainVectorOutbox({ tenantId });
    const [row] = await prisma.$queryRaw<Array<{ embedding: string }>>`
      SELECT embedding::text AS embedding FROM vector_records
      WHERE tenant_id = ${tenantId} AND source_id = ${id}`;
    expect(row?.embedding).toBe(toVectorLiteral(deterministicEmbedding(original.chunkText)));
  }));

  it("queues nothing the second time for the same generation, and again for a new one", async () => fixture(async (tenantId, userId) => {
    await writeTaskForPrincipal({ id: `task-${randomUUID()}`, tenantId, title: "Reembed", status: "open",
      scope: { scopeType: "org", scopeId: tenantId } }, { kind: "user", userId });
    const counts = [
      (await queueReembedAll({ tenantId, generation: 1 })).queued,
      (await queueReembedAll({ tenantId, generation: 1 })).queued,
      (await queueReembedAll({ tenantId, generation: 2 })).queued
    ];
    expect(counts).toEqual([1, 0, 1]);
  }));

  it("puts dead vector jobs back to pending for one workspace only", async () => fixture(async (tenantId, userId) => fixture(async (otherTenantId, otherUserId) => {
    const jobs = [];
    for (const [id, owner, principal] of [[tenantId, tenantId, userId], [otherTenantId, otherTenantId, otherUserId]] as const) {
      await writeTaskForPrincipal({ id: `task-${randomUUID()}`, tenantId: owner, title: "Dead", status: "open",
        scope: { scopeType: "org", scopeId: id } }, { kind: "user", userId: principal });
      await prisma.continuityOutbox.updateMany({ where: { tenantId: owner, queueName: "vector-index" },
        data: { status: "dead", attempts: 5 } });
      jobs.push(await prisma.continuityOutbox.findFirstOrThrow({ where: { tenantId: owner, queueName: "vector-index" } }));
    }
    expect(await requeueDeadVectorJobs(tenantId)).toBe(1);
    expect(await prisma.continuityOutbox.findUniqueOrThrow({ where: { id: jobs[0]!.id } }))
      .toMatchObject({ status: "pending", attempts: 0 });
    expect(await prisma.continuityOutbox.findUniqueOrThrow({ where: { id: jobs[1]!.id } }))
      .toMatchObject({ status: "dead", attempts: 5 });
    await drainVectorOutbox({ tenantId });
    expect(await prisma.vectorRecord.count({ where: { tenantId } })).toBe(1);
  })));

  it("does not flag possible duplicates during a re-embed", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    for (const key of ["reembed.alpha", "reembed.beta"]) {
      await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
        fact: { id: `fact-${randomUUID()}`, tenantId, key, valueJson, scope } }));
      await drainVectorOutbox({ tenantId });
    }
    const where = { tenantId, eventType: "knowledge.fact_possible_duplicate_detected" };
    const before = await prisma.eventLog.count({ where });
    expect(before).toBe(1);
    await prisma.$executeRaw`DELETE FROM fact_possible_duplicates WHERE tenant_id = ${tenantId}`;
    await queueReembedAll({ tenantId, generation: 1 });
    await drainVectorOutbox({ tenantId });
    expect(await prisma.eventLog.count({ where })).toBe(before);
    expect(await prisma.$queryRaw`SELECT 1 FROM fact_possible_duplicates WHERE tenant_id = ${tenantId}`)
      .toHaveLength(0);
  }));

  it("skips archived records on a re-embed", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const factId = `fact-${randomUUID()}`;
    await commit(await prepare({ kind: "fact.create", operationKey: randomUUID(), principal,
      fact: { id: factId, tenantId, key: "reembed.archived", valueJson: { value: "old" }, scope } }));
    await commit(await prepare({ kind: "fact.archive", operationKey: randomUUID(), principal,
      tenantId, factId, expectedRevision: 1 }));
    await writeTaskForPrincipal({ id: `task-${randomUUID()}`, tenantId, title: "Gone", status: "archived",
      scope }, principal);
    await writeDecisionForPrincipal({ id: `decision-${randomUUID()}`, tenantId, title: "Gone",
      status: "archived", scope }, principal);
    expect(await queueReembedAll({ tenantId, generation: 1 })).toEqual({ queued: 0 });
  }));

  it("a standalone fact write survives a deadlock with a vector job", async () => fixture(async (tenantId, userId) => {
    const principal = { kind: "user" as const, userId };
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const firstId = `fact-a-${randomUUID()}`;
    const secondId = `fact-b-${randomUUID()}`;
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu" };
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: firstId, tenantId, key: "deadlock.alpha", valueJson, scope } }));
    await drainVectorOutbox({ tenantId });
    await commit(await prepare({ kind: "fact.upsert", operationKey: randomUUID(), principal,
      fact: { id: secondId, tenantId, key: "deadlock.beta", valueJson, scope } }));
    const holder = await holdFactRow(tenantId, secondId);
    const drain = drainVectorOutbox({ tenantId, maxJobs: 1 });
    const jobPid = await waitForBlockedBy(holder.pid);
    const write = upsertFactForPrincipal({ id: firstId, tenantId, key: "deadlock.alpha", valueJson, scope,
      linkedFactId: secondId, linkKind: "extends", expectedRevision: 1 }, principal);
    await waitForBlockedBy(jobPid);
    holder.release();
    await holder.done;
    const [written, drained] = await Promise.allSettled([write, drain]);
    expect(drained).toEqual({ status: "fulfilled", value: { processed: 1, failed: 0 } });
    expect(written).toEqual({ status: "fulfilled",
      value: { id: firstId, revision: 2, changed: true, alreadyApplied: false } });
    expect((await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: firstId } } }))
      .linkedFactId).toBe(secondId);
  }));
});
