import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { CAPTURE_INACTIVITY_TTL_SEC, appendPair, buildCaptureHook, flushSession, sweepCaptureSessions, type CapturedPair } from "./capture.js";
import { issueHookToken } from "./hook-auth/index.js";
import { createHttpApp } from "./http.js";
import { startExtractionFixture, type ExtractionFixture } from "./test-extraction.js";

const redis = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://fake";
  return { lists: new Map<string, string[]>(), calls: [] as string[], failNextExec: false, failNextPush: false };
});

vi.mock("ioredis", () => {
  class FakeRedis {
    async rpush(key: string, value: string): Promise<number> {
      if (redis.failNextPush) {
        redis.failNextPush = false;
        throw new Error("redis unavailable");
      }
      const list = redis.lists.get(key) ?? [];
      list.push(value);
      redis.lists.set(key, list);
      return list.length;
    }
    async ltrim(key: string, start: number): Promise<"OK"> {
      redis.lists.set(key, (redis.lists.get(key) ?? []).slice(start));
      return "OK";
    }
    async expire(): Promise<number> {
      return 1;
    }
    async llen(key: string): Promise<number> {
      return (redis.lists.get(key) ?? []).length;
    }
    async lrange(key: string): Promise<string[]> {
      redis.calls.push("lrange");
      return redis.lists.get(key) ?? [];
    }
    async del(key: string): Promise<number> {
      redis.calls.push("del");
      return redis.lists.delete(key) ? 1 : 0;
    }
    multi() {
      const queued: (() => unknown)[] = [];
      const chain = {
        lrange: (key: string) => (queued.push(() => redis.lists.get(key) ?? []), chain),
        del: (key: string) => (queued.push(() => redis.lists.delete(key) ? 1 : 0), chain),
        exec: async () => {
          redis.calls.push("multi");
          if (redis.failNextExec) {
            redis.failNextExec = false;
            throw new Error("redis unavailable");
          }
          return queued.map((run) => [null, run()]);
        }
      };
      return chain;
    }
  }
  return { Redis: FakeRedis };
});

const prompt = (text: string): CapturedPair => ({
  tool: "brain_capture_event",
  input: { eventType: "hook.userpromptsubmit", payload: { prompt: text } },
  output: {},
  ts: Date.now()
});

describe("redis-backed buffer", () => {
  let fixture: ExtractionFixture;
  let claims: Claims;

  beforeEach(async () => {
    redis.lists.clear();
    redis.calls.length = 0;
    fixture = await startExtractionFixture();
    claims = fixture.claims;
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("OPENAI_BASE_URL", fixture.fake.baseUrl);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.cleanup();
  });

  it("keeps flushing for a person after one flush throws", async () => {
    const first = `redis-a-${randomUUID()}`;
    const second = `redis-b-${randomUUID()}`;
    await appendPair(first, prompt("first-prompt"));
    await appendPair(second, prompt("second-prompt"));
    redis.failNextExec = true;
    expect(await flushSession(first, claims)).toBe("blocked");
    expect(await flushSession(second, claims)).toBe("flushed");
    expect(fixture.fake.requestBodies).toHaveLength(1);
    expect(fixture.fake.requestBodies[0]).toContain("second-prompt");
    expect(await flushSession(first, claims)).toBe("flushed");
    expect(fixture.fake.requestBodies).toHaveLength(2);
    expect(fixture.fake.requestBodies[1]).toContain("first-prompt");
  }, 30_000);

  it("answers 204 for a stored hook event when the buffer is down", async () => {
    const { raw } = await issueHookToken({ userId: fixture.actorId, tenantId: fixture.tenantId, label: "redis down", host: "codex" });
    const server = await new Promise<Server>((resolve) => {
      const listener = createHttpApp({ hookTokenOnly: true }).listen(0, "127.0.0.1", () => resolve(listener));
    });
    try {
      redis.failNextPush = true;
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, {
        method: "POST",
        headers: { Authorization: `Bearer ${raw}`, "Content-Type": "application/json" },
        body: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: randomUUID(), prompt: "buffer is down" })
      });
      expect(res.status).toBe(204);
      expect(await prisma.eventLog.count({ where: { tenantId: fixture.tenantId, eventType: "hook.userpromptsubmit" } })).toBe(1);
      expect(redis.failNextPush).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("reads and clears the list in one transaction", async () => {
    const sessionId = `redis-atomic-${randomUUID()}`;
    await appendPair(sessionId, prompt("atomic-prompt"));
    await flushSession(sessionId, claims);
    expect(redis.calls).toEqual(["multi"]);
  }, 30_000);

  it("never touches the shared list when it forgets a session", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const sessionId = `redis-forget-${randomUUID()}`;
    await buildCaptureHook(sessionId, claims)("brain_capture_event", prompt("forget-prompt").input, {});
    await flushSession(sessionId, claims);
    await appendPair(sessionId, prompt("other-instance-prompt"));
    redis.calls.length = 0;
    const swept = await sweepCaptureSessions(Date.now() + CAPTURE_INACTIVITY_TTL_SEC * 1000 + 1);
    expect(swept.forgotten).toBe(1);
    expect(redis.lists.get(`mcp:capture:${sessionId}`)).toHaveLength(1);
  }, 30_000);
});
