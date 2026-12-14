# Session Capture — Architecture

**Status:** Implemented (`services/mcp-server/src/capture.ts`)
**Related:** [REMOTE_MCP_SERVER.SPEC.md](./REMOTE_MCP_SERVER.SPEC.md) (the host transport)

---

## Problem

OneBrain's core claim — *"Switch agents. The context travels with you."* — is only true if memory accumulates from agent activity. Relying on the agent to call `brain.upsert_fact` / `brain.record_decision` / `brain.record_task` on its own is fragile: passive users, distracted agents, sessions that end abruptly, or non-Claude clients all produce zero memory writes.

---

## Goal

Every `tools/call` flowing through the MCP HTTP transport is **silently buffered**; once a window fills it's flushed as a single `brain.ingest_text` so the LLM extraction pipeline turns the agent's actual activity into facts/decisions/tasks. The agent doesn't need to cooperate.

**Key properties:**
1. Transparent — client sees no extra latency on the response path; flush is fire-and-forget.
2. Best-effort — capture failures never break tool calls.
3. Stateless transport, stateful capture — Redis-backed buffer survives the per-request server lifecycle.

---

## Where it lives

```
services/mcp-server/
├── src/
│   ├── http.ts               ← Express + Streamable HTTP transport
│   ├── mcp-server.ts         ← buildMcpServer(claims, opts?) — opts.onToolCall
│   ├── capture.ts            ← THIS spec — buffer + window + flush
│   └── …
```

Capture is wired in `http.ts`'s `POST /mcp` handler:

```ts
const sessionId = req.headers['x-mcp-session-id']
  ?? `${claims.sub}:${claims.tenant_id}`;
res.setHeader('X-MCP-Session-Id', sessionId);

const server = buildMcpServer(claims, {
  onToolCall: buildCaptureHook(sessionId, claims),
});
```

`buildMcpServer` invokes `opts.onToolCall(toolName, input, structuredOutput)` after each successful `tools/call` (try/caught — capture errors never propagate).

---

## Buffer (capture.ts)

**Storage**

| `REDIS_URL` set? | Backend                                    | Survives restart? |
|------------------|--------------------------------------------|-------------------|
| yes              | Redis list under `mcp:capture:<sessionId>` | yes               |
| no               | Per-process `Map<sessionId, CapturedPair[]>` | no             |

The Redis client is reused across the JTI replay store and the capture buffer; both fall back to in-memory the same way.

**Per-pair shape**

```ts
type CapturedPair = {
  tool: string;       // e.g. "brain.search"
  input: unknown;     // tool arguments
  output: unknown;    // structured tool response
  ts: number;         // ms since epoch
};
```

**Inactivity TTL** — Redis keys expire 30 min after the last `appendPair` (`CAPTURE_INACTIVITY_TTL_SEC`). Buffers that go cold get garbage-collected without a flush.

---

## Session ID

Header `X-MCP-Session-Id` (echoed back to the client) → fall-through to `${claims.sub}:${claims.tenant_id}`.

- Clients that disambiguate sessions (e.g. multiple parallel conversations) can send the header to keep buffers separate.
- Clients that don't send it accumulate per-(user, tenant). Pragmatic default; activity from one user gets ingested as a single rolling stream.

---

## Window + flush

```ts
const count = await appendPair(sessionId, pair);
if (count >= CAPTURE_WINDOW_SIZE) void flushSession(sessionId, claims);
```

`flushSession` drains the buffer, serializes the pairs, truncates if over `CAPTURE_MAX_TOKENS` (drop oldest first), and dispatches:

```ts
dispatchToolCall({
  tool: "brain.ingest_text",
  input: {
    tenantId: claims.tenant_id,
    actorId:  claims.sub,
    content,
    format:    "plaintext",
    sourceRef: "mcp://session-capture",
    scope:     { scopeType: "individual", scopeId: claims.sub, projectId: claims.sub },
    meta:      { source: "session-captured", sessionId },
  }
}, undefined, { claims });
```

`brain.ingest_text` runs the LLM extraction pipeline that already exists for any explicit ingest call — no new code path; capture is just one more caller.

**Loop guard** — `brain.ingest_text` itself is in `SKIP_TOOLS` so a flush capturing itself can't happen. (Also: `flushSession` calls `dispatchToolCall` directly rather than going through the SDK Server, so the `onToolCall` hook isn't even invoked on the flush.)

---

## Configuration

| Env var                            | Default | Effect |
|------------------------------------|---------|--------|
| `ONE_BRAIN_CAPTURE_WINDOW_SIZE`    | `10`    | Flush after N tool calls accumulate |
| `ONE_BRAIN_CAPTURE_MAX_TOKENS`     | `4000`  | Truncate oldest pairs above this token estimate |
| `REDIS_URL`                        | unset   | Enables Redis-backed buffer; otherwise per-process |

`stdio` transport doesn't pass `opts.onToolCall` to `buildMcpServer`, so capture is **HTTP-only**. Local stdio agents don't ingest themselves.

---

## What's stored downstream

A captured flush produces one event per session window with:
- `source: "session-captured"` (distinguishes from explicit `brain.upsert_fact` / etc.)
- `sourceRef: "mcp://session-capture"`
- `meta.sessionId` for traceability

The `source` field has been the contract since the original capture spec — auto-captured items are queryable as a class for future UI features.

---

## Acceptance (already met)

- **AC1 — Transparent passthrough.** `onToolCall` is awaited but the capture body is `appendPair` (cheap) + `void flushSession` (fire-and-forget). Errors are swallowed in `buildMcpServer`'s try/catch.
- **AC2 — Context capture.** A 10-call session produces one `brain.ingest_text` → at least one fact/decision/task is upserted (depends on extracted content).
- **AC3 — Agent agnosticism.** Works with any MCP Streamable HTTP client: Claude.ai, Codex, Cursor, custom.
- **AC4 — Ingest correctness.** `tenantId` and `actorId` are pulled from the validated JWT claims; existing PII redaction in `safety.ts` runs as part of `dispatchToolCall`.
- **AC5 — Failure resilience.** Capture never blocks. Redis outage falls back to in-memory; ingest failure is logged to stderr.
- **AC6 — Configurable.** Window size and token cap are env-tunable.

---

## History

This file was originally a forward-looking spec for `services/capture-proxy/` — a standalone process that would proxy stdio MCP traffic and extract context. The proxy moved twice:
1. Out of stdio and into a separate `services/mcp-http` HTTP gateway.
2. Out of mcp-http and into `services/mcp-server` itself, once the SDK's `StreamableHTTPServerTransport` made a separate gateway redundant.

The buffer/window/flush shape stayed the same across both moves; what changed is the host. Open questions in the original spec (windowed batching, source-tagging, 4k token cap) all stand.
