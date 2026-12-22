import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import type { Claims } from "@one-brain/contracts";
import { signClaims } from "@one-brain/auth-middleware";
import { AGENT_SESSION_PROMPT, EXTRACTION_PROMPT, ensureTenant, prisma } from "@one-brain/ingest-service";
import { issueHookToken, revokeHookToken } from "./hook-auth/index.js";
import { createHttpApp, sessionKey } from "./http.js";
import { CAPTURE_IDLE_FLUSH_MS, drainPairs, sweepCaptureSessions } from "./capture.js";
import { deleteTenantRows, resetCaptureState, startFakeOpenAI, waitFor, type FakeOpenAI } from "./test-extraction.js";

const secret = "http-hook-test-secret";
const tenantId = `http-hook-${randomUUID()}`;
const userId = randomUUID();
let server: Server;
let tokenOnlyServer: Server;
let baseUrl: string;
let tokenOnlyUrl: string;
let hookToken: string;
let previousSecret: string | undefined;
const extraUserIds: string[] = [];
const extraTenantIds: string[] = [];

function listen(app: ReturnType<typeof createHttpApp>): Promise<Server> {
  return new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
}

function urlOf(listener: Server): string {
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("HTTP test server has no TCP address");
  return `http://127.0.0.1:${address.port}`;
}

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  await ensureTenant(tenantId);
  await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
  await prisma.userTenantMembership.create({ data: { userId, tenantId, role: "owner" } });
  hookToken = (await issueHookToken({ userId, tenantId, label: "hook route test", host: "codex" })).raw;
  previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  server = await listen(createHttpApp());
  tokenOnlyServer = await listen(createHttpApp({ hookTokenOnly: true }));
  baseUrl = urlOf(server);
  tokenOnlyUrl = urlOf(tokenOnlyServer);
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tokenOnlyServer) await new Promise<void>((resolve) => tokenOnlyServer.close(() => resolve()));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  for (const id of [tenantId, ...extraTenantIds]) await deleteTenantRows(id);
  await prisma.user.deleteMany({ where: { id: { in: [userId, ...extraUserIds] } } });
});

function post(path: string, token: string | undefined, body: string, url = baseUrl, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers
    },
    body,
    signal: AbortSignal.timeout(10_000)
  });
}

function postEvent(token: string | undefined, event: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return post("/hook", token, JSON.stringify(event), baseUrl, headers);
}

function eventCount(eventType: string): Promise<number> {
  return prisma.eventLog.count({ where: { tenantId, eventType } });
}

describe("POST /hook", () => {
  it("stores a raw hook event under its event type", async () => {
    const res = await postEvent(hookToken, { hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Edit" });
    expect(res.status).toBe(204);
    const row = await prisma.eventLog.findFirst({ where: { tenantId, eventType: "hook.posttooluse" } });
    expect((row?.payloadJson as { tool_name: string }).tool_name).toBe("Edit");
  });

  it("reads the event name from event_name and event too", async () => {
    expect((await postEvent(hookToken, { event_name: "beforeSubmitPrompt" })).status).toBe(204);
    expect((await postEvent(hookToken, { event: "Stop" })).status).toBe(204);
    expect(await eventCount("hook.beforesubmitprompt")).toBe(1);
    expect(await eventCount("hook.stop")).toBe(1);
  });

  it("falls back to hook.event when the event has no name", async () => {
    expect((await postEvent(hookToken, { session_id: "s2" })).status).toBe(204);
    expect(await eventCount("hook.event")).toBe(1);
  });

  it("refuses a request with no token", async () => {
    const before = await eventCount("hook.notoken");
    expect((await postEvent(undefined, { hook_event_name: "NoToken" })).status).toBe(401);
    expect(await eventCount("hook.notoken")).toBe(before);
  });

  it("refuses a signed JWT on /hook", async () => {
    const jwt = signClaims({
      sub: userId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"]
    }, secret, { expiresIn: "1h", jti: randomUUID() });
    expect((await postEvent(jwt, { hook_event_name: "JwtEvent" })).status).toBe(401);
    expect(await eventCount("hook.jwtevent")).toBe(0);
  });

  it("refuses a body that is not a JSON object", async () => {
    expect((await post("/hook", hookToken, "[]")).status).toBe(400);
    expect((await post("/hook", hookToken, "x")).status).toBe(400);
  });

  it("answers 413 for an event over the body limit and stays up", async () => {
    const res = await postEvent(hookToken, { hook_event_name: "Big", blob: "a".repeat(5 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect((await postEvent(hookToken, { hook_event_name: "After" })).status).toBe(204);
  });
});

describe("revoked hook token", () => {
  it("refuses a revoked hook token", async () => {
    const issued = await issueHookToken({ userId, tenantId, label: "revoked route test", host: "cursor" });
    expect((await revokeHookToken(issued.id, userId)).ok).toBe(true);
    const before = await eventCount("hook.revoked");
    expect((await postEvent(issued.raw, { hook_event_name: "Revoked" })).status).toBe(401);
    expect(await eventCount("hook.revoked")).toBe(before);
  });
});

describe("hookTokenOnly", () => {
  it("refuses /mcp without a token when JWT_SECRET is unset", async () => {
    delete process.env.JWT_SECRET;
    try {
      const res = await post("/mcp", undefined, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), tokenOnlyUrl);
      expect(res.status).toBe(401);
    } finally {
      process.env.JWT_SECRET = secret;
    }
  });
});


type Person = { id: string; token: string; tokenId: string };

async function newPerson(inTenant = tenantId): Promise<Person> {
  const id = randomUUID();
  extraUserIds.push(id);
  await prisma.user.create({ data: { id, email: `${id}@test.local` } });
  await prisma.userTenantMembership.create({ data: { userId: id, tenantId: inTenant, role: "owner" } });
  const issued = await issueHookToken({ userId: id, tenantId: inTenant, label: "extraction test", host: "codex" });
  return { id, token: issued.raw, tokenId: issued.id };
}

const prompt = (session: string, text: string) => ({ hook_event_name: "UserPromptSubmit", session_id: session, prompt: text });
const toolResult = (session: string, tool: string, input: unknown, response: unknown = "done") => ({
  hook_event_name: "PostToolUse", session_id: session, tool_name: tool, tool_input: input, tool_response: response
});
const stop = (session: string) => ({ hook_event_name: "Stop", session_id: session });

describe("extraction from hook events", () => {
  let fake: FakeOpenAI;
  let person: Person;

  beforeEach(async () => {
    fake = await startFakeOpenAI();
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("OPENAI_BASE_URL", fake.baseUrl);
    person = await newPerson();
  });

  afterEach(async () => {
    resetCaptureState();
    vi.unstubAllEnvs();
    await fake.close();
  });

  async function send(who: Person, ...events: unknown[]): Promise<void> {
    for (const event of events) expect((await postEvent(who.token, event)).status).toBe(204);
  }

  async function postMixedEvents(session: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await send(person, i % 2 === 0
        ? prompt(session, `${session} prompt ${i}`)
        : toolResult(session, "Read", { file: `${session}-file-${i}` }));
    }
  }

  it("extracts from a session of hook events posted with a hook token", async () => {
    const session = `extract-${randomUUID()}`;
    await postMixedEvents(session, 10);
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain(`${session} prompt 0`);
  }, 30_000);

  it("keeps two agent sessions in separate buffers", async () => {
    const one = `s-one-${randomUUID()}`;
    const two = `s-two-${randomUUID()}`;
    await postMixedEvents(one, 6);
    await postMixedEvents(two, 6);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fake.requestBodies).toHaveLength(0);
    await postMixedEvents(one, 4);
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain(one);
    expect(fake.requestBodies[0]).not.toContain(two);
  }, 30_000);

  it("flushes a short turn when the agent stops", async () => {
    const session = `turn-${randomUUID()}`;
    await send(person, prompt(session, "move payroll export to a queue"),
      toolResult(session, "Read", { file: "a" }), toolResult(session, "Edit", { file: "b" }), stop(session));
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("move payroll export to a queue");
  }, 30_000);

  it("extracts a turn that is only a prompt", async () => {
    const session = `prompt-only-${randomUUID()}`;
    await send(person, prompt(session, "we ship on Fridays"), stop(session));
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
  }, 30_000);

  it("does not extract tool results of one repeated tool with no prompt", async () => {
    const quiet = `reads-${randomUUID()}`;
    await send(person, toolResult(quiet, "Read", { file: "a" }), toolResult(quiet, "Read", { file: "b" }),
      toolResult(quiet, "Read", { file: "c" }), stop(quiet));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fake.requestBodies).toHaveLength(0);
    const control = `control-${randomUUID()}`;
    await send(person, prompt(control, "control prompt"), stop(control));
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
  }, 30_000);

  it("does not send tool starts or session starts to the model", async () => {
    const session = `starts-${randomUUID()}`;
    const marker = `start-only-${randomUUID()}`;
    await send(person,
      { hook_event_name: "SessionStart", session_id: session, source: marker },
      prompt(session, "decide the queue name"),
      { hook_event_name: "PreToolUse", session_id: session, tool_name: "Bash", tool_input: { command: marker } },
      stop(session));
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("decide the queue name");
    expect(fake.requestBodies[0]).not.toContain(marker);
  }, 30_000);

  it("sends hook sessions to the model as a transcript", async () => {
    const session = `transcript-${randomUUID()}`;
    await send(person, prompt(session, "pick the region"), toolResult(session, "Read", { file: "a" }), stop(session));
    await waitFor(() => fake.requestBodies.length > 0);
    const user = (JSON.parse(fake.requestBodies[0]!) as { messages: { role: string; content: string }[] })
      .messages.find((message) => message.role === "user")!.content;
    expect(user.startsWith("Format: transcript")).toBe(true);
    expect(user).toContain("User: pick the region");
    expect(user).not.toContain("eventId");
  }, 30_000);

  it("cannot name another person's buffer", async () => {
    fake.respondWith({ facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }] });
    const ownTenant = `http-hook-own-${randomUUID()}`;
    extraTenantIds.push(ownTenant);
    await ensureTenant(ownTenant);
    const owner = await newPerson(ownTenant);
    const other = await newPerson(ownTenant);
    await send(owner, { hook_event_name: "UserPromptSubmit", prompt: "production runs in Frankfurt" });
    const stolen = await postEvent(other.token, { hook_event_name: "Stop" },
      { "X-MCP-Session-Id": `${owner.id}:${ownTenant}` });
    expect(stolen.status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fake.requestBodies).toHaveLength(0);
    await send(owner, { hook_event_name: "Stop" });
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("production runs in Frankfurt");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const written = await prisma.fact.findMany({ where: { tenantId: ownTenant, key: "deploy.region" }, select: { scopeType: true, scopeId: true } });
    expect(written).toEqual([{ scopeType: "individual", scopeId: owner.id }]);
  }, 30_000);

  it("flushes on a turn end that names a tool", async () => {
    const session = `end-tool-${randomUUID()}`;
    await send(person, prompt(session, "rename the queue"),
      { hook_event_name: "SessionEnd", session_id: session, tool_name: "Bash" });
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("rename the queue");
  }, 30_000);

  it("gives the agent-session prompt to a capture flush but not to a direct ingest", async () => {
    const session = `rules-${randomUUID()}`;
    await send(person, prompt(session, "pick the region"), stop(session));
    await waitFor(() => fake.requestBodies.length > 0);
    const systemOf = (body: string) => (JSON.parse(body) as { messages: { role: string; content: string }[] })
      .messages.find((message) => message.role === "system")!.content;
    expect(systemOf(fake.requestBodies[0]!)).toBe(AGENT_SESSION_PROMPT);
    const jwt = signClaims({ sub: person.id, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"] },
      secret, { expiresIn: "1h", jti: randomUUID() });
    const res = await post("/mcp", jwt, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "brain_ingest_text", arguments: { tenantId, actorId: person.id, content: "Weekly sync notes",
        format: "transcript", scope: { scopeType: "individual", scopeId: person.id } } }
    }));
    expect(res.status).toBe(200);
    await waitFor(() => fake.requestBodies.length > 1);
    expect(fake.requestBodies).toHaveLength(2);
    expect(systemOf(fake.requestBodies[1]!)).toBe(EXTRACTION_PROMPT);
  }, 30_000);

  async function newWorkspace(): Promise<string> {
    const id = `http-hook-access-${randomUUID()}`;
    extraTenantIds.push(id);
    await ensureTenant(id);
    return id;
  }

  function respondWithRecords(): void {
    fake.respondWith({
      facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }],
      decisions: [{ title: "Deploy to Frankfurt", rationale: "Lowest latency for our users" }],
      tasks: [{ title: "Move the database to Frankfurt", status: "open" }]
    });
  }

  function writtenRecords(inTenant: string): Promise<number[]> {
    return Promise.all([
      prisma.fact.count({ where: { tenantId: inTenant } }),
      prisma.decision.count({ where: { tenantId: inTenant } }),
      prisma.task.count({ where: { tenantId: inTenant } })
    ]);
  }

  function bufferOf(who: Person, inTenant: string, session: string): Promise<unknown[]> {
    return drainPairs(sessionKey({ sub: who.id, tenant_id: inTenant } as Claims, session));
  }

  const idleSweep = () => sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);

  it("keys the buffer by conversation_id when the event has no session_id", async () => {
    const first = `conversation-a-${randomUUID()}`;
    const second = `conversation-b-${randomUUID()}`;
    await send(person, { hook_event_name: "UserPromptSubmit", conversation_id: first, prompt: "first conversation" });
    await send(person, { hook_event_name: "UserPromptSubmit", conversation_id: second, prompt: "second conversation" });
    expect(await bufferOf(person, tenantId, first)).toHaveLength(1);
    expect(await bufferOf(person, tenantId, second)).toHaveLength(1);
  }, 30_000);

  it("does not extract for a person removed from the workspace", async () => {
    respondWithRecords();
    const workspace = await newWorkspace();
    const removed = await newPerson(workspace);
    const session = `removed-${randomUUID()}`;
    await send(removed, prompt(session, "we deploy to Frankfurt"));
    await prisma.userTenantMembership.delete({ where: { userId_tenantId: { userId: removed.id, tenantId: workspace } } });
    expect((await idleSweep()).flushed).toBe(0);
    expect(fake.requestBodies).toHaveLength(0);
    expect(await writtenRecords(workspace)).toEqual([0, 0, 0]);
    expect(await bufferOf(removed, workspace, session)).toEqual([]);
  }, 30_000);

  it("does not extract under a revoked hook token", async () => {
    respondWithRecords();
    const workspace = await newWorkspace();
    const holder = await newPerson(workspace);
    const session = `revoked-${randomUUID()}`;
    await send(holder, prompt(session, "we deploy to Frankfurt"));
    expect((await revokeHookToken(holder.tokenId, holder.id)).ok).toBe(true);
    expect((await idleSweep()).flushed).toBe(0);
    expect(fake.requestBodies).toHaveLength(0);
    expect(await writtenRecords(workspace)).toEqual([0, 0, 0]);
    expect(await bufferOf(holder, workspace, session)).toEqual([]);
  }, 30_000);

  it("still extracts when access is unchanged", async () => {
    respondWithRecords();
    const workspace = await newWorkspace();
    const member = await newPerson(workspace);
    const session = `unchanged-${randomUUID()}`;
    await send(member, prompt(session, "we deploy to Frankfurt"));
    expect((await idleSweep()).flushed).toBe(1);
    expect(fake.requestBodies).toHaveLength(1);
    expect(await writtenRecords(workspace)).toEqual([1, 1, 1]);
  }, 30_000);

  it("a second hook token of the same person does not rescue a revoked one", async () => {
    const workspace = await newWorkspace();
    const first = await newPerson(workspace);
    const issued = await issueHookToken({ userId: first.id, tenantId: workspace, label: "second host", host: "cursor" });
    const second: Person = { id: first.id, token: issued.raw, tokenId: issued.id };
    const fedByFirst = `token-a-${randomUUID()}`;
    const fedBySecond = `token-b-${randomUUID()}`;
    await send(first, prompt(fedByFirst, "prompt under token a"));
    await send(second, prompt(fedBySecond, "prompt under token b"));
    expect((await revokeHookToken(first.tokenId, first.id)).ok).toBe(true);
    await idleSweep();
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("prompt under token b");
    expect(fake.requestBodies[0]).not.toContain("prompt under token a");
  }, 30_000);

  it("a failed access check does not jam the person's flushes", async () => {
    const workspace = await newWorkspace();
    const member = await newPerson(workspace);
    const failed = `check-fails-${randomUUID()}`;
    const later = `check-ok-${randomUUID()}`;
    await send(member, prompt(failed, "prompt before the failed check"));
    const findFirst = prisma.hookToken.findFirst.bind(prisma.hookToken);
    const lookup = vi.spyOn(prisma.hookToken, "findFirst").mockRejectedValue(new Error("database unavailable"));
    try {
      await idleSweep();
      expect(fake.requestBodies).toHaveLength(0);
    } finally {
      lookup.mockImplementation(findFirst);
    }
    await send(member, prompt(later, "prompt after the failed check"), stop(later));
    await waitFor(() => fake.requestBodies.length > 0);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("prompt after the failed check");
  }, 30_000);

  async function loginSession(who: Person, inTenant: string): Promise<{ sessionId: string; jwt: string }> {
    const sessionId = randomUUID();
    await prisma.refreshToken.create({ data: { userId: who.id, tenantId: inTenant, sessionId, tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000) } });
    const jwt = signClaims({ sub: who.id, tenant_id: inTenant, session_id: sessionId, roles: ["owner"],
      scopes: ["brain.read", "brain.capture"] }, secret, { expiresIn: "1h", jti: randomUUID() });
    return { sessionId, jwt };
  }

  async function promptOverMcp(jwt: string, session: string, text: string): Promise<void> {
    const res = await post("/mcp", jwt, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "brain_capture_event", arguments: { eventType: "hook.userpromptsubmit", payload: { prompt: text } } }
    }), baseUrl, { "X-MCP-Session-Id": session });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("\"accepted\":true");
  }

  it("does not extract after the login session is revoked", async () => {
    respondWithRecords();
    const workspace = await newWorkspace();
    const member = await newPerson(workspace);
    const login = await loginSession(member, workspace);
    const session = `login-revoked-${randomUUID()}`;
    await promptOverMcp(login.jwt, session, "we deploy to Frankfurt");
    await prisma.refreshToken.updateMany({ where: { userId: member.id, sessionId: login.sessionId }, data: { revokedAt: new Date() } });
    expect((await idleSweep()).flushed).toBe(0);
    expect(fake.requestBodies).toHaveLength(0);
    expect(await writtenRecords(workspace)).toEqual([0, 0, 0]);
    expect(await bufferOf(member, workspace, session)).toEqual([]);
  }, 30_000);

  it("still extracts while the login session is active", async () => {
    respondWithRecords();
    const workspace = await newWorkspace();
    const member = await newPerson(workspace);
    const login = await loginSession(member, workspace);
    await promptOverMcp(login.jwt, `login-active-${randomUUID()}`, "we deploy to Frankfurt");
    expect((await idleSweep()).flushed).toBe(1);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("we deploy to Frankfurt");
  }, 30_000);

  it("refuses a hook token that calls a write tool directly", async () => {
    const res = await post("/mcp", hookToken, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "brain_upsert_fact", arguments: { tenantId, actorId: userId, key: "k", value: "v" } }
    }));
    expect(await res.text()).toContain("Missing required scope: brain.write");
    expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
  });
});

describe("sessionKey", () => {
  const claims = { sub: "alice", tenant_id: "acme" } as Claims;

  it("scopes a client id to the person and keeps an echoed id unchanged", () => {
    expect(sessionKey(claims)).toBe("alice:acme");
    expect(sessionKey(claims, "")).toBe("alice:acme");
    expect(sessionKey(claims, "alice:acme")).toBe("alice:acme");
    expect(sessionKey(claims, "alice:acme:s1")).toBe("alice:acme:s1");
    expect(sessionKey(claims, "s1")).toBe("alice:acme:s1");
  });

  it("replaces a long client id with its hash", () => {
    const long = "s".repeat(5000);
    const key = sessionKey(claims, long);
    expect(key).toMatch(/^alice:acme:[0-9a-f]{64}$/);
    expect(sessionKey(claims, key)).toBe(key);
  });

  it("never returns another person's key", () => {
    expect(sessionKey(claims, "bob:acme")).toBe("alice:acme:bob:acme");
    expect(sessionKey(claims, "alice:acmeX")).toBe("alice:acme:alice:acmeX");
  });
});
