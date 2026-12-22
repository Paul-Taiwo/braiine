import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import {
  CAPTURE_IDLE_FLUSH_MS,
  CAPTURE_INACTIVITY_TTL_SEC,
  CAPTURE_MAX_BUFFERED_PAIRS,
  CAPTURE_MAX_SESSIONS_PER_USER,
  CAPTURE_MAX_STORED_PAIR_CHARS,
  CAPTURE_RECORDED_LINE_CHARS,
  CAPTURE_RECORDED_LIST_SIZE,
  CAPTURE_SOURCE_REF,
  appendPair,
  buildCaptureHook,
  drainPairs,
  flushSession,
  sweepCaptureSessions,
  type CapturedPair
} from "./capture.js";
import { extractionKind, recordedLine, serialize, truncate } from "./capture-transcript.js";
import { handleMcpRequest } from "./mcp-server.js";
import { deleteTenantRows, resetCaptureState, startExtractionFixture, waitFor, type ExtractionFixture, type FakeOpenAI } from "./test-extraction.js";

const claims = { tenant_id: "t", sub: "u", scopes: ["brain.write"] } as Claims;

beforeEach(async () => {
  resetCaptureState();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function hookPair(eventType: string, payload: Record<string, unknown> = {}): CapturedPair {
  return {
    tool: "brain_capture_event",
    input: { eventType, payload },
    output: { ok: true },
    ts: Date.now()
  };
}

function promptPair(text: string): CapturedPair {
  return hookPair("hook.userpromptsubmit", { prompt: text });
}

function resultPair(toolName: string, marker: string, response = "ok"): CapturedPair {
  return hookPair("hook.posttooluse", { tool_name: toolName, tool_input: { marker }, tool_response: response });
}

async function capture(sessionId: string, pair: CapturedPair): Promise<CapturedPair[]> {
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  await buildCaptureHook(sessionId, claims)(pair.tool, pair.input, pair.output);
  return drainPairs(sessionId);
}

describe("extractionKind", () => {
  it("counts hook events by event type", () => {
    const types = ["hook.userpromptsubmit", "hook.notification", "hook.precompact", "hook.subagentstop"];
    const pairs = Array.from({ length: 10 }, (_, i) => hookPair(types[i % types.length]!));
    expect(new Set(pairs.map(extractionKind)).size).toBe(4);
  });

  it("still counts ordinary calls by tool name", () => {
    const pairs: CapturedPair[] = Array.from({ length: 10 }, () => ({
      tool: "brain_search",
      input: { query: "x" },
      output: {},
      ts: Date.now()
    }));
    expect(new Set(pairs.map(extractionKind)).size).toBe(1);
  });

  it("counts a Read and an Edit as two kinds and ten Reads as one", () => {
    const reads = Array.from({ length: 10 }, (_, i) => resultPair("Read", `r${i}`));
    expect(new Set(reads.map(extractionKind)).size).toBe(1);
    expect(new Set([resultPair("Read", "a"), resultPair("Edit", "b")].map(extractionKind)).size).toBe(2);
  });
});

describe("recordedLine", () => {
  it("never leaves half of a character at the cut", () => {
    const line = recordedLine(`${"x".repeat(CAPTURE_RECORDED_LINE_CHARS - 1)}\u{1F600} tail`);
    expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
    expect(line.length).toBeLessThanOrEqual(CAPTURE_RECORDED_LINE_CHARS);
  });
});

describe("buildCaptureHook", () => {
  it("keeps a One Brain tool's own hook event out of the buffer", async () => {
    const pair = hookPair("hook.posttooluse", { tool_name: "mcp__one-brain__brain_search", tool_response: "x" });
    expect(await capture("own-tool", pair)).toEqual([]);
  });

  it("keeps another tool's hook result", async () => {
    expect(await capture("other-tool", resultPair("Edit", "m"))).toHaveLength(1);
  });

  it("keeps a tool whose name only contains brain", async () => {
    expect(await capture("lookalike", resultPair("mcp__other__search_brain_cells", "m"))).toHaveLength(1);
  });

  it("does not buffer a tool start or a session start", async () => {
    expect(await capture("tool-start", hookPair("hook.pretooluse", { tool_name: "Bash", tool_input: { command: "ls" } }))).toEqual([]);
    expect(await capture("session-start", hookPair("hook.sessionstart", { source: "startup" }))).toEqual([]);
  });
});

describe("stored pairs", () => {
  it("stores a bounded pair that renders the same transcript text", async () => {
    const huge = "x".repeat(3_000_000);
    const pairs = [
      hookPair("hook.posttooluse", { tool_name: "Bash", tool_input: { command: huge }, tool_response: huge }),
      promptPair(huge),
      hookPair("hook.notification", { message: huge }),
      { tool: "brain_search", input: { query: huge }, output: { hits: huge }, ts: Date.now(), activatedSkill: "deploy" }
    ];
    for (const pair of pairs) {
      const sessionId = `bounded-${randomUUID()}`;
      await appendPair(sessionId, pair);
      const [stored] = await drainPairs(sessionId);
      expect(JSON.stringify(stored).length).toBeLessThanOrEqual(CAPTURE_MAX_STORED_PAIR_CHARS);
      expect(serialize([stored!])).toBe(serialize([pair]));
      expect(extractionKind(stored!)).toBe(extractionKind(pair));
    }
  });

  it("drops the oldest pair past the session limit", async () => {
    const sessionId = `full-${randomUUID()}`;
    for (let i = 0; i < CAPTURE_MAX_BUFFERED_PAIRS + 5; i++) await appendPair(sessionId, resultPair("Read", `m-${i}-end`));
    const drained = await drainPairs(sessionId);
    expect(drained).toHaveLength(CAPTURE_MAX_BUFFERED_PAIRS);
    expect(serialize([drained[0]!])).toContain("m-5-end");
    expect(serialize([drained.at(-1)!])).toContain(`m-${CAPTURE_MAX_BUFFERED_PAIRS + 4}-end`);
  });

  it("does not buffer a new session past the person's limit", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const person = { tenant_id: "t", sub: randomUUID(), scopes: ["brain.write"] } as Claims;
    const sessions = Array.from({ length: CAPTURE_MAX_SESSIONS_PER_USER + 1 }, () => `many-${randomUUID()}`);
    const hook = (sessionId: string) => buildCaptureHook(sessionId, person);
    const pair = promptPair("p");
    for (const sessionId of sessions) await hook(sessionId)(pair.tool, pair.input, pair.output);
    expect(await drainPairs(sessions.at(-1)!)).toEqual([]);
    await hook(sessions[0]!)(pair.tool, pair.input, pair.output);
    expect(await drainPairs(sessions[0]!)).toHaveLength(2);
    for (const sessionId of sessions.slice(1, -1)) await drainPairs(sessionId);
  });
});

describe("truncate", () => {
  it("keeps the prompt when tool results overflow the budget", () => {
    const pairs = [
      promptPair("move payroll export to a queue"),
      ...Array.from({ length: 12 }, (_, i) => resultPair("Bash", `result-${i}`, "x".repeat(200_000)))
    ];
    const kept = serialize(truncate(pairs, 4000));
    expect(kept).toContain("move payroll export to a queue");
    expect(kept).not.toContain("result-0");
    expect(kept).toContain("result-11");
  });
});

describe("flushing", () => {
  let fixture: ExtractionFixture;
  let fake: FakeOpenAI;
  let tenantId: string;
  let actorId: string;
  let flushClaims: Claims;

  beforeEach(async () => {
    fixture = await startExtractionFixture();
    ({ fake, tenantId, actorId, claims: flushClaims } = fixture);
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("OPENAI_BASE_URL", fake.baseUrl);
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  function record(sessionId: string, pair: CapturedPair): Promise<void> {
    return buildCaptureHook(sessionId, flushClaims)(pair.tool, pair.input, pair.output);
  }

  async function bufferHookEvents(sessionId: string, types: string[]): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await appendPair(sessionId, hookPair(types[i % types.length]!, { marker: `buffered-${i}` }));
    }
  }

  async function callTenTimes(sessionId: string, scopes: string[]): Promise<void> {
    fake.respondWith({ facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }] });
    const scoped = { ...flushClaims, scopes };
    const hook = buildCaptureHook(sessionId, scoped);
    for (let i = 0; i < 10; i++) await hook(i % 2 === 0 ? "brain_search" : "brain_get_fact", { query: `call-${i}` }, { ok: true });
    await flushSession(sessionId, scoped, Date.now(), { ignoreCooldown: true });
  }

  it("buffers, extracts and writes nothing for a read-only token", async () => {
    const sessionId = `read-only-${randomUUID()}`;
    await callTenTimes(sessionId, ["brain.read"]);
    expect(await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1)).toEqual({ flushed: 0, forgotten: 0 });
    expect(fake.requestBodies).toHaveLength(0);
    expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
  }, 30_000);

  it.each([[["brain.capture"]], [["brain.read", "brain.write"]]])("extracts for a token with scopes %j", async (scopes) => {
    await callTenTimes(`can-write-${randomUUID()}`, scopes);
    expect(fake.requestBodies).toHaveLength(1);
    expect(await prisma.fact.count({ where: { tenantId, key: "deploy.region" } })).toBe(1);
  }, 30_000);

  it("writes no entities or edges from a session, even when the model returns them", async () => {
    fake.respondWith({
      facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }],
      entities: [{ type: "service", name: "api", attrs: {} }, { type: "service", name: "db", attrs: {} }],
      edges: [{ from: "api", to: "db", kind: "depends_on" }]
    });
    const sessionId = `graph-${randomUUID()}`;
    await record(sessionId, promptPair("the api depends on the db"));
    await flushSession(sessionId, flushClaims);
    expect(await prisma.fact.count({ where: { tenantId, key: "deploy.region" } })).toBe(1);
    expect(await prisma.entity.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.entityEdge.count({ where: { tenantId } })).toBe(0);
  }, 30_000);

  it("stores a decision without a reason and the fact next to it", async () => {
    fake.respondWith({
      facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }],
      decisions: [{ title: "Use Postgres", rationale: "" }]
    });
    const sessionId = `no-reason-${randomUUID()}`;
    await record(sessionId, promptPair("we use Postgres and deploy to Frankfurt"));
    expect(await flushSession(sessionId, flushClaims)).toBe("flushed");
    expect(await prisma.fact.count({ where: { tenantId, key: "deploy.region" } })).toBe(1);
    const decisions = await prisma.decision.findMany({ where: { tenantId }, select: { title: true, rationale: true } });
    expect(decisions).toEqual([{ title: "Use Postgres", rationale: null }]);
  }, 30_000);

  it("sends a session made only of hook events to extraction", async () => {
    const sessionId = `flush-mixed-${randomUUID()}`;
    await bufferHookEvents(sessionId, ["hook.userpromptsubmit", "hook.notification", "hook.precompact", "hook.subagentstop"]);
    await flushSession(sessionId, flushClaims);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("buffered-0");
  }, 30_000);

  it("does not send a session of one repeated hook event", async () => {
    const sessionId = `flush-repeat-${randomUUID()}`;
    await bufferHookEvents(sessionId, ["hook.notification"]);
    await flushSession(sessionId, flushClaims);
    expect(fake.requestBodies).toHaveLength(0);
  }, 30_000);

  it("flushes a session that has gone quiet", async () => {
    const sessionId = `quiet-${randomUUID()}`;
    await record(sessionId, promptPair("quiet-prompt"));
    await record(sessionId, resultPair("Read", "quiet-read"));
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(swept.flushed).toBe(1);
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("quiet-prompt");
    const again = await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(again.flushed).toBe(0);
    expect(fake.requestBodies).toHaveLength(1);
  }, 30_000);

  it("does not flush a session that is still active", async () => {
    await record(`active-${randomUUID()}`, promptPair("active-prompt"));
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS - 1000);
    expect(swept).toEqual({ flushed: 0, forgotten: 0 });
    expect(fake.requestBodies).toHaveLength(0);
  }, 30_000);

  it("extracts a session's last turn before forgetting it", async () => {
    const sessionId = `forgotten-${randomUUID()}`;
    await record(sessionId, promptPair("forgotten-prompt"));
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1);
    expect(swept).toEqual({ flushed: 1, forgotten: 1 });
    expect(fake.requestBodies).toHaveLength(1);
    expect(fake.requestBodies[0]).toContain("forgotten-prompt");
    const again = await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1);
    expect(again).toEqual({ flushed: 0, forgotten: 0 });
  }, 30_000);

  it("keeps a session that could not be flushed because of the cap", async () => {
    const later = Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1;
    const used = Array.from({ length: 4 }, () => `cap-used-${randomUUID()}`);
    for (const sessionId of used) {
      await record(sessionId, promptPair("cap-used"));
      await flushSession(sessionId, flushClaims, later);
    }
    const waiting = `cap-waiting-${randomUUID()}`;
    await record(waiting, promptPair("cap-waiting-prompt"));
    expect(fake.requestBodies).toHaveLength(4);
    const blocked = await sweepCaptureSessions(later + 1000);
    expect(blocked.flushed).toBe(0);
    expect(fake.requestBodies).toHaveLength(4);
    const open = await sweepCaptureSessions(later + CAPTURE_IDLE_FLUSH_MS);
    expect(open).toEqual({ flushed: 1, forgotten: 1 });
    expect(fake.requestBodies).toHaveLength(5);
    expect(fake.requestBodies[4]).toContain("cap-waiting-prompt");
  }, 30_000);

  it("extracts after the token expired", async () => {
    fake.respondWith({ facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }] });
    const expired = { ...flushClaims, exp: Math.floor(Date.now() / 1000) - 60 };
    await buildCaptureHook(`expired-${randomUUID()}`, expired)("brain_capture_event", promptPair("we deploy to Frankfurt").input, {});
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(swept.flushed).toBe(1);
    expect(await prisma.fact.count({ where: { tenantId, key: "deploy.region" } })).toBe(1);
  }, 30_000);

  it("writes nothing for a person who is no longer a member", async () => {
    fake.respondWith({ facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }] });
    await prisma.userTenantMembership.deleteMany({ where: { userId: actorId } });
    const expired = { ...flushClaims, exp: Math.floor(Date.now() / 1000) - 60 };
    await buildCaptureHook(`removed-${randomUUID()}`, expired)("brain_capture_event", promptPair("we deploy to Frankfurt").input, {});
    await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
  }, 30_000);

  it("keeps an event that arrives while the final flush is running", async () => {
    const sessionId = `racing-${randomUUID()}`;
    await record(sessionId, promptPair("first-prompt"));
    const release = fake.holdNext();
    const later = Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1;
    const sweep = sweepCaptureSessions(later);
    await waitFor(() => fake.requestBodies.length > 0);
    await record(sessionId, promptPair("second-prompt"));
    release();
    expect(await sweep).toEqual({ flushed: 1, forgotten: 0 });
    expect(fake.requestBodies[0]).toContain("first-prompt");
    const next = await sweepCaptureSessions(later + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(next.flushed).toBe(1);
    expect(fake.requestBodies).toHaveLength(2);
    expect(fake.requestBodies[1]).toContain("second-prompt");
    expect(fake.requestBodies[1]).not.toContain("first-prompt");
  }, 30_000);

  it("does not forget a session whose flush is still queued", async () => {
    const busy = `busy-${randomUUID()}`;
    const queued = `queued-${randomUUID()}`;
    await record(busy, promptPair("busy-prompt"));
    await record(queued, promptPair("queued-prompt"));
    const release = fake.holdNext();
    const running = flushSession(busy, flushClaims);
    await waitFor(() => fake.requestBodies.length > 0);
    await buildCaptureHook(queued, flushClaims)("brain_capture_event", { eventType: "hook.stop", payload: {} }, {});
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1);
    expect(swept).toEqual({ flushed: 0, forgotten: 0 });
    release();
    await running;
    await waitFor(() => fake.requestBodies.length > 1);
    expect(fake.requestBodies).toHaveLength(2);
    expect(fake.requestBodies.filter((body) => body.includes("queued-prompt"))).toHaveLength(1);
  }, 30_000);

  it("a stuck extraction for one person does not hold up another person's idle flush", async () => {
    const other = await fixture.addPerson();
    const stuck = `stuck-${randomUUID()}`;
    const free = `free-${randomUUID()}`;
    await record(stuck, promptPair("stuck-prompt"));
    await buildCaptureHook(free, other)("brain_capture_event", promptPair("free-prompt").input, {});
    const release = fake.holdNext();
    const sweep = sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    await waitFor(() => fake.requestBodies.length > 1);
    expect(fake.requestBodies.some((body) => body.includes("stuck-prompt"))).toBe(true);
    expect(fake.requestBodies.some((body) => body.includes("free-prompt"))).toBe(true);
    release();
    expect(await sweep).toEqual({ flushed: 2, forgotten: 0 });
  }, 30_000);

  it("a stuck extraction does not stop old sessions being forgotten", async () => {
    const other = await fixture.addPerson();
    const later = Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1;
    await record(`stuck-${randomUUID()}`, promptPair("stuck-prompt"));
    const release = fake.holdNext();
    const stuckSweep = sweepCaptureSessions(later);
    await waitFor(() => fake.requestBodies.length > 0);
    const done = `done-${randomUUID()}`;
    await buildCaptureHook(done, other)("brain_capture_event", promptPair("done-prompt").input, {});
    await flushSession(done, other);
    expect(await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1)).toEqual({ flushed: 0, forgotten: 1 });
    release();
    expect(await stuckSweep).toEqual({ flushed: 1, forgotten: 1 });
  }, 30_000);

  it("lists what an earlier flush saved ahead of the next transcript", async () => {
    fake.respondWith({ facts: [{ key: "deploy.target", value: "Production runs in Frankfurt", confidence: 0.9 }] });
    const sessionId = `plain-${randomUUID()}`;
    await record(sessionId, promptPair("first-prompt"));
    await flushSession(sessionId, flushClaims);
    await record(sessionId, promptPair("second-prompt"));
    await flushSession(sessionId, flushClaims, Date.now() + CAPTURE_IDLE_FLUSH_MS);
    expect(fake.requestBodies).toHaveLength(2);
    const user = (JSON.parse(fake.requestBodies[1]!) as { messages: { role: string; content: string }[] })
      .messages.find((message) => message.role === "user")!.content;
    expect(user).toBe("Format: transcript\n\n---\n\nAlready recorded:\n- fact deploy.target: Production runs in Frankfurt\n\n---\n\nUser: second-prompt");
  }, 30_000);

  it("limits extractions per person across sessions", async () => {
    const sessions = Array.from({ length: 5 }, () => `capped-${randomUUID()}`);
    for (const [i, sessionId] of sessions.entries()) {
      await record(sessionId, promptPair(`capped-prompt-${i}`));
      await flushSession(sessionId, flushClaims);
    }
    expect(fake.requestBodies).toHaveLength(4);
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_IDLE_FLUSH_MS + 1);
    expect(swept.flushed).toBe(1);
    expect(fake.requestBodies).toHaveLength(5);
    expect(fake.requestBodies[4]).toContain("capped-prompt-4");
  }, 30_000);

  it("runs one extraction at a time per person", async () => {
    const release = fake.holdNext();
    const first = `serial-a-${randomUUID()}`;
    const second = `serial-b-${randomUUID()}`;
    await record(first, promptPair("serial-prompt-a"));
    await record(second, promptPair("serial-prompt-b"));
    const flushes = [flushSession(first, flushClaims), flushSession(second, flushClaims)];
    await waitFor(() => fake.requestBodies.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fake.requestBodies).toHaveLength(1);
    release();
    await Promise.all(flushes);
    expect(fake.requestBodies).toHaveLength(2);
  }, 30_000);

  describe("already recorded list", () => {
    const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");
    const HEADER = "Already recorded:\n";
    const LIST_END = "\n\n---\n\n";

    function at(index: number): Date {
      return new Date(BASE_TIME + index * 1000);
    }

    async function saveFact(tenant: string, person: string, key: string, index: number, extra: Record<string, unknown> = {}) {
      await prisma.fact.create({ data: {
        id: `fact-${randomUUID()}`, tenantId: tenant, key, valueJson: { value: `value of ${key}` },
        scopeType: "individual", scopeId: person, sourceRef: CAPTURE_SOURCE_REF, createdAt: at(index), ...extra
      } });
    }

    async function saveDecision(tenant: string, person: string, title: string, rationale: string | null, index: number, status = "open") {
      await prisma.decision.create({ data: {
        id: `dec-${randomUUID()}`, tenantId: tenant, title, rationale, status,
        scopeType: "individual", scopeId: person, sourceRef: CAPTURE_SOURCE_REF, createdAt: at(index)
      } });
    }

    async function saveTask(tenant: string, person: string, title: string, index: number, status = "open") {
      await prisma.task.create({ data: {
        id: `task-${randomUUID()}`, tenantId: tenant, title, status,
        scopeType: "individual", scopeId: person, sourceRef: CAPTURE_SOURCE_REF, createdAt: at(index)
      } });
    }

    function sentContent(request = 0): string {
      const body = JSON.parse(fake.requestBodies[request]!) as { messages: { content: string }[] };
      return body.messages[1]!.content;
    }

    function listedLines(request = 0): string[] {
      const content = sentContent(request);
      if (!content.includes(HEADER)) return [];
      return content.split(HEADER)[1]!.split(LIST_END)[0]!.split("\n").map((line) => line.replace(/^- /, ""));
    }

    async function flushOnePrompt(): Promise<void> {
      const sessionId = `list-${randomUUID()}`;
      await record(sessionId, promptPair("list-prompt"));
      await flushSession(sessionId, flushClaims);
    }

    it("sends the newest records oldest first, capped, cleaned and cut", async () => {
      const factCount = CAPTURE_RECORDED_LIST_SIZE + 1;
      for (let i = 0; i < factCount; i++) await saveFact(tenantId, actorId, `k.${i}`, i);
      await saveDecision(tenantId, actorId, "Use  Postgres\nnow", "because\n\nit is  fine", factCount);
      await saveDecision(tenantId, actorId, "Ship weekly", null, factCount + 1);
      await saveTask(tenantId, actorId, "x".repeat(CAPTURE_RECORDED_LINE_CHARS * 2), factCount + 2);
      await flushOnePrompt();
      const lines = listedLines();
      const total = factCount + 3;
      const dropped = total - CAPTURE_RECORDED_LIST_SIZE;
      const expectedFacts = Array.from({ length: factCount - dropped }, (_, i) => `fact k.${i + dropped}: value of k.${i + dropped}`);
      expect(lines).toEqual([
        ...expectedFacts,
        "decision: Use Postgres now (because it is fine)",
        "decision: Ship weekly",
        `task: ${"x".repeat(CAPTURE_RECORDED_LINE_CHARS * 2)}`.slice(0, CAPTURE_RECORDED_LINE_CHARS)
      ]);
      expect(lines).toHaveLength(CAPTURE_RECORDED_LIST_SIZE);
    }, 30_000);

    it("never lists another person's records or another tenant's records", async () => {
      const other = await fixture.addPerson();
      const otherTenant = `capture-list-other-${randomUUID().replaceAll("-", "")}`;
      await prisma.tenant.create({ data: { id: otherTenant, name: otherTenant } });
      try {
        await saveFact(tenantId, actorId, "mine.fact", 1);
        await saveFact(tenantId, other.sub, "theirs.fact", 2);
        await saveDecision(tenantId, other.sub, "Their decision", "r", 3);
        await saveTask(tenantId, other.sub, "Their task", 4);
        await saveFact(otherTenant, actorId, "elsewhere.fact", 5);
        await saveFact(tenantId, actorId, "project.fact", 6, { scopeType: "project" });
        await flushOnePrompt();
        expect(listedLines()).toEqual(["fact mine.fact: value of mine.fact"]);
      } finally {
        await deleteTenantRows(otherTenant);
      }
    }, 30_000);

    it("lists only records that session capture saved", async () => {
      fake.respondWith({
        facts: [{ key: "captured.fact", value: "Captured fact", confidence: 0.9 }],
        decisions: [{ title: "Captured decision", rationale: "Captured reason" }],
        tasks: [{ title: "Captured task", status: "open" }]
      });
      await flushOnePrompt();
      fake.respondWith({});
      const writer = { ...flushClaims, scopes: ["brain.read", "brain.write"] };
      const scope = { scopeType: "individual", scopeId: actorId };
      const saved: [string, Record<string, unknown>][] = [
        ["brain_upsert_fact", { id: `fact-${randomUUID()}`, key: "hand.fact", valueJson: { value: "Hand fact" } }],
        ["brain_record_decision", { id: `dec-${randomUUID()}`, title: "Hand decision", rationale: "Hand reason" }],
        ["brain_record_task", { id: `task-${randomUUID()}`, title: "Hand task", status: "open" }]
      ];
      for (const [name, args] of saved) {
        const result = await handleMcpRequest({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call",
          params: { name, arguments: { tenantId, scope, ...args } } }, writer) as { isError?: boolean };
        expect(result.isError).not.toBe(true);
      }
      expect(await prisma.fact.count({ where: { tenantId, key: "hand.fact" } })).toBe(1);
      expect(await prisma.decision.count({ where: { tenantId, title: "Hand decision" } })).toBe(1);
      expect(await prisma.task.count({ where: { tenantId, title: "Hand task" } })).toBe(1);
      await flushOnePrompt();
      expect(listedLines(1).sort()).toEqual([
        "decision: Captured decision (Captured reason)",
        "fact captured.fact: Captured fact",
        "task: Captured task"
      ]);
    }, 30_000);

    it("leaves out retracted and archived records", async () => {
      await saveFact(tenantId, actorId, "live.fact", 1);
      await saveFact(tenantId, actorId, "retracted.fact", 2, { validUntil: new Date(Date.now() - 60_000) });
      await saveDecision(tenantId, actorId, "Archived decision", "r", 3, "archived");
      await saveTask(tenantId, actorId, "Archived task", 4, "archived");
      await saveTask(tenantId, actorId, "Live task", 5);
      await flushOnePrompt();
      expect(listedLines()).toEqual(["fact live.fact: value of live.fact", "task: Live task"]);
    }, 30_000);

    async function tracedContents(): Promise<string[]> {
      const traces = await prisma.packetTrace.findMany({ where: { tenantId }, select: { inputJson: true } });
      return traces.map((trace) => (trace.inputJson as { request: { content: string } }).request.content);
    }

    it("sends exactly the bare transcript when nothing is saved", async () => {
      await flushOnePrompt();
      const traced = await tracedContents();
      expect(traced).toHaveLength(1);
      expect(sentContent()).toBe(`Format: transcript${LIST_END}${traced[0]}`);
    }, 30_000);

    it("keeps the list out of everything that is stored or traced", async () => {
      await saveFact(tenantId, actorId, "mine.fact", 1);
      await saveDecision(tenantId, actorId, "Mine decision", "because", 2);
      fake.respondWith({ facts: [{ key: "deploy.region", value: "Frankfurt is the production region", confidence: 0.9 }] });
      await flushOnePrompt();
      expect(listedLines()).toEqual(["fact mine.fact: value of mine.fact", "decision: Mine decision (because)"]);
      const traced = await tracedContents();
      expect(traced).toHaveLength(1);
      expect(sentContent()).toBe(`Format: transcript${LIST_END}${HEADER}- fact mine.fact: value of mine.fact\n- decision: Mine decision (because)${LIST_END}${traced[0]}`);
      const tracedAndEvents = JSON.stringify([
        await prisma.packetTrace.findMany({ where: { tenantId }, select: { inputJson: true, policyTraceJson: true, outputMetaJson: true, retrievalTraceJson: true } }),
        await prisma.eventLog.findMany({ where: { tenantId } })
      ]);
      expect(tracedAndEvents).not.toContain("value of mine.fact");
      expect(tracedAndEvents).not.toContain("Mine decision (because)");
      const records = JSON.stringify([
        await prisma.fact.findMany({ where: { tenantId }, select: { key: true, valueJson: true, sourceRef: true } }),
        await prisma.decision.findMany({ where: { tenantId }, select: { title: true, rationale: true, sourceRef: true } }),
        await prisma.task.findMany({ where: { tenantId }, select: { title: true, sourceRef: true } })
      ]);
      expect(tracedAndEvents + records).not.toContain("Already recorded");
    }, 30_000);

    it("still extracts when the list cannot be read", async () => {
      await saveFact(tenantId, actorId, "mine.fact", 1);
      const failing = vi.spyOn(prisma.fact, "findMany").mockRejectedValueOnce(new Error("list unavailable"));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await flushOnePrompt();
        expect(failing).toHaveBeenCalled();
        expect(fake.requestBodies).toHaveLength(1);
        expect(sentContent()).not.toContain("Already recorded");
        expect(sentContent()).toContain("list-prompt");
        expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain("list unavailable");
      } finally {
        stderr.mockRestore();
        failing.mockRestore();
      }
    }, 30_000);
  });
});
