# Remote MCP Server — Architecture

**Status:** Implemented (`services/mcp-server`)
**Related:** [CAPTURE_PROXY.SPEC.md](./CAPTURE_PROXY.SPEC.md) (session capture), platform-api OAuth module

---

## Goal

Users copy one URL into their agent's MCP config:

```json
{
  "mcpServers": {
    "one-brain": {
      "url": "https://<mcp-server-host>/mcp"
    }
  }
}
```

First connection opens OneBrain login in a browser; afterwards every agent session captures context automatically. No installs, no API keys, no manual tool calls.

---

## Architecture

```
Agent (Claude.ai / Codex / Cursor / OpenCode)
        │
        │  MCP Streamable HTTP (JSON-RPC over HTTP, optionally SSE)
        ▼
┌─────────────────────────────────────────────────┐
│  services/mcp-server                            │
│                                                 │
│  /healthz                                       │
│  /.well-known/oauth-protected-resource (RFC 9728)│
│  POST /mcp  ─ auth middleware (JWT/JWKS)        │
│              ─ buildMcpServer(claims, hooks)    │
│              ─ StreamableHTTPServerTransport    │
│              ─ session-capture hook             │
└─────────────────────────────────────────────────┘
        │ (capture flush, after every N tool calls)
        ▼
┌─────────────────────────────────────────────────┐
│  brain.ingest_text  (LLM extraction → Postgres) │
└─────────────────────────────────────────────────┘
        ▲
        │
        │  OAuth 2.1 + DCR (RFC 7591) authorization
        │
┌─────────────────────────────────────────────────┐
│  services/platform-api  (auth server)           │
│  /.well-known/oauth-authorization-server (RFC 8414)│
│  POST /oauth/register                           │
│  GET  /oauth/authorize  (consent screen)        │
│  POST /oauth/token  (PKCE S256, refresh, revoke)│
└─────────────────────────────────────────────────┘
```

---

## Authentication — OAuth 2.1 + DCR

mcp-server is an **OAuth 2.1 protected resource**; platform-api is the **authorization server**. The flow follows MCP's standard discovery + RFC 9728 + RFC 7591 + PKCE S256.

### First connection (no token)

```
1. Agent → POST /mcp                                     [no Authorization]
2. mcp-server → 401 Unauthorized
                WWW-Authenticate: Bearer realm="mcp",
                                  resource_metadata="https://mcp-server/.well-known/oauth-protected-resource"
3. Agent fetches the resource metadata → discovers authorization_server URL (platform-api)
4. Agent fetches platform-api's /.well-known/oauth-authorization-server (RFC 8414)
5. Agent self-registers via POST /oauth/register (RFC 7591 DCR — public client, no secret, PKCE S256 mandatory)
6. Agent opens browser → /oauth/authorize?client_id=…&response_type=code&code_challenge=…&scope=brain.read+brain.write
7. User logs in (or is logged in) → consent screen (no auto-approve) → approves
8. Authorization code returned to agent's redirect_uri
9. Agent → POST /oauth/token with code + code_verifier → access token (1h) + refresh token (1y)
10. Agent retries POST /mcp with Bearer access_token → succeeds
```

### Token shape (platform-api JWT)

```json
{
  "sub":       "user_abc123",
  "tenant_id": "acme-corp",
  "roles":     ["member"],
  "scopes":    ["brain.read", "brain.write"],
  "iat":       1700000000,
  "exp":       1700003600,
  "jti":       "sess_xyz"
}
```

Refresh tokens rotate on use (replay detection per RFC 6749 §10.4); revocation goes through `POST /oauth/revoke` (RFC 7009).

---

## Transport — Streamable HTTP

Backed by `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport`.

```
POST /mcp
Authorization: Bearer <jwt>
Content-Type: application/json

{ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { ... } }
```

Stateless mode (`sessionIdGenerator: undefined`) — each request builds a fresh `Server` instance after auth. `GET /mcp` is rejected with 405 (we don't run server-initiated SSE in the current build).

A new `Server` is built per request via `buildMcpServer(claims, opts?)` — claims are baked in so tool authorization happens inside `dispatchToolCall`. The `opts.onToolCall` hook is what wires session capture (see CAPTURE_PROXY.SPEC).

### What changes vs stdio transport

|              | stdio (local dev)              | Streamable HTTP (remote)        |
|--------------|--------------------------------|---------------------------------|
| Auth         | `MCP_DEFAULT_*` / `MCP_CLAIMS_JSON` env | OAuth 2.1 → JWT Bearer  |
| Deployment   | User's machine                 | Cloud (Railway / etc.)          |
| User setup   | npx + env vars                 | One URL                         |
| Capture      | Disabled (no session boundary) | Enabled (per-session buffer)    |

Tool handlers (`brain.search`, `brain.upsert_fact`, etc.) are identical — same `dispatchToolCall` path.

---

## Session Capture

See [CAPTURE_PROXY.SPEC.md](./CAPTURE_PROXY.SPEC.md) for the buffer, window, and ingest behavior. Wired in `http.ts` via:

```ts
const sessionId = req.headers['x-mcp-session-id'] ?? `${claims.sub}:${claims.tenant_id}`;
const server = buildMcpServer(claims, { onToolCall: buildCaptureHook(sessionId, claims) });
```

Capture is invisible to the client — flushes are fire-and-forget, errors swallowed.

---

## Files

| File | Role |
|---|---|
| `services/mcp-server/src/http.ts`         | Express app, auth middleware, `POST /mcp`, `/healthz`, `/.well-known/oauth-protected-resource` |
| `services/mcp-server/src/mcp-server.ts`   | `buildMcpServer(claims, opts?)`, tool definitions, dispatch wiring |
| `services/mcp-server/src/capture.ts`      | Session-capture buffer + `buildCaptureHook` |
| `services/mcp-server/src/policy.ts`       | JTI replay-protection store (Redis or in-memory) |
| `packages/auth-middleware/`               | Shared JWT validation (used here + by platform-api) |
| `services/platform-api/src/modules/oauth/` | Authorization-server endpoints + consent UI |

---

## Deployment

| Host                                  | Service          |
|---------------------------------------|------------------|
| `<mcp-server-host>/mcp`               | `services/mcp-server` |
| `<platform-api-host>/oauth/*`         | `services/platform-api` |
| `<web-host>/`                         | one_brain_web SPA |

Required env vars on the mcp-server service:
- `JWT_SECRET` (production — without it the server falls back to `MCP_DEFAULT_*` dev claims and prints a warning)
- `OAUTH_AUTHORIZATION_SERVER` — points at platform-api's public URL (advertised via the protected-resource metadata)
- `DATABASE_URL` — same Postgres as platform-api
- `REDIS_URL` (optional, recommended) — JTI replay store + capture buffer durability
- `PORT` (default 3030)

---

## Acceptance (already met)

1. **Zero-install setup** — Claude.ai connector accepts the URL; no local process required.
2. **Auth flow completes** — first connection bounces through `/oauth/authorize` consent and returns to the agent.
3. **Token reused** — refresh tokens (1y) rotate on use; replay attempts are rejected.
4. **Tool calls work** — every tool in `TOOL_DEFINITIONS` succeeds over the HTTP transport.
5. **Capture works** — session activity flushes to `brain.ingest_text` after the configured window.
6. **Tenant isolation** — JWT `tenant_id` is enforced inside `dispatchToolCall` via `enforceTenantAndPolicy`.
7. **Crash resilience** — extraction failures are logged; tool calls still succeed.

---

## History

This file was originally a forward-looking spec for a separate `services/mcp-http` proxy. That service was implemented, then folded into `services/mcp-server` once the SDK's `StreamableHTTPServerTransport` made a separate gateway redundant. The capture buffer that lived in mcp-http now lives in `mcp-server/src/capture.ts`.
