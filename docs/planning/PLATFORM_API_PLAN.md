# Platform API — Web Backend Plan

Last updated: 2026-03-15 (WAT)  
Scope: Connecting `one-brain-web` (React/Vite) to the One Brain monorepo backend

---

## Problem

The web app (`/Users/mac/Documents/Projects/one-brain-web`) has a fully built UI shell
(marketing page, authenticated app routes for Dashboard, Knowledge Library, Connect Agents,
Projects/Scopes, Audit, Settings) with all data hardcoded. It needs a real backend that:

1. Signs users up and in, issues JWTs
2. Serves dashboard reads (facts, decisions, tasks, events, stats)
3. Manages tenant/project data
4. Generates agent tokens (MCP config for the Connect Agents page)

The MCP server already handles agents. The web app needs a parallel human-facing API.

---

## Architecture

```
Browser (React/Vite)
    │
    │  REST + Authorization: Bearer <jwt>
    ▼
Platform API  ← new: services/platform-service/
    │
    │  Prisma (shared @one-brain/db)
    │  Service fns (@one-brain/ingest-service)
    │  Auth (@one-brain/auth-middleware)
    ▼
Postgres + pgvector
    ▲
    │  same DB, same packages
    │
MCP Server  ← agents (Cursor, Claude, etc.)
```

**Key principle:** The web app never calls the MCP server. The MCP server and Platform API
are siblings — both hit the same Postgres through the same Prisma client. No bridging or proxy.

---

## What already exists (reuse)

| Package | What it provides |
|---|---|
| `@one-brain/auth-middleware` | `verifyJwt`, `authenticate`, `enforceTenantBinding`, `requireScope` |
| `@one-brain/contracts` | `ClaimsSchema`, `FactWriteSchema`, all Zod schemas |
| `@one-brain/db` | Prisma client, shared schema |
| `ingest-service/src/db.ts` | `upsertFact`, `upsertDecision`, `upsertTask`, `queryMemoryEvents` |
| `ingest-service/src/artifact.ts` | `listArtifacts`, `readArtifact` |
| `ingest-service/src/server.ts` | Already exposes `POST /ingest/facts|decisions|tasks` on `:8080` |

The MCP tool handlers in `mcp-server/src/index.ts` contain the exact Prisma queries for
`brain.search`, `brain.profile`, `brain.resume_state`, etc. The Platform API copies those
queries directly — it does not call MCP over the wire.

---

## New service: `services/platform-service/`

Same structure as `ingest-service`: `package.json`, `tsconfig.json`, `src/server.ts`.
Runs on `:3000` (or configurable via `PORT` env var).

### File structure

```
services/platform-service/
  package.json
  tsconfig.json
  src/
    server.ts       ← HTTP server, route dispatch
    auth.ts         ← signup, signin, token mint/verify
    routes/
      facts.ts
      decisions.ts
      tasks.ts
      events.ts
      artifacts.ts
      stats.ts
      projects.ts
      agent-tokens.ts
```

---

## Auth routes

```
POST /auth/signup
POST /auth/signin
POST /auth/refresh
GET  /auth/me
```

### Signup flow

1. Validate `{ email, password }`.
2. Hash password with `bcrypt`.
3. Create `users` row (see schema below).
4. Provision a `tenants` row if new (or attach to existing invite).
5. Mint JWT with `jwt.sign()` using the existing `ClaimsSchema` shape:
   ```json
   {
     "sub": "<userId>",
     "tenant_id": "<tenantId>",
     "roles": ["owner"],
     "scopes": ["brain.read", "brain.write"]
   }
   ```
6. Return `{ token, expiresAt, user: { id, email, tenantId } }`.

### Signin flow

1. Look up user by email.
2. `bcrypt.compare(password, user.passwordHash)`.
3. Mint JWT with same shape.
4. Return same response shape as signup.

### JWT secret

Same `JWT_SECRET` env var used by `ingest-service` and `mcp-server`. All three services
share the secret — a token minted by the Platform API is accepted by the MCP server and
the ingest-service automatically.

---

## Database additions

One new table — add to `infra/migrations/011_users.up.sql`:

```sql
CREATE TABLE IF NOT EXISTS users (
  id           TEXT        NOT NULL PRIMARY KEY,
  tenant_id    TEXT        NOT NULL REFERENCES tenants(id),
  email        TEXT        NOT NULL UNIQUE,
  password_hash TEXT       NOT NULL,
  role         TEXT        NOT NULL DEFAULT 'owner',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_tenant ON users (tenant_id);
```

Add the `User` model to `packages/db/prisma/schema.prisma`.

---

## Dashboard / read routes

All routes require `Authorization: Bearer <token>`. Auth enforced via
`authenticate()` + `enforceTenantBinding()` from `@one-brain/auth-middleware`.

```
GET  /api/v1/facts            → prisma.fact.findMany({ tenantId, ...filters })
GET  /api/v1/decisions        → prisma.decision.findMany({ tenantId })
GET  /api/v1/tasks            → prisma.commitment.findMany({ tenantId })
GET  /api/v1/events           → queryMemoryEvents() from ingest-service/src/db.ts
GET  /api/v1/artifacts        → listArtifacts() from ingest-service/src/artifact.ts
GET  /api/v1/stats            → counts + p95 latency aggregated from event_logs
GET  /api/v1/projects         → distinct (scopeType, scopeId) groups from facts/events
```

All are thin Prisma wrappers. No MCP call. Common query params: `?limit=`, `?before=`,
`?scopeId=`, `?scopeType=`, `?projectId=`.

---

## Tenant management routes

```
GET    /api/v1/tenant               → tenant details + plan tier
PATCH  /api/v1/tenant               → update display name
GET    /api/v1/tenant/members       → list users in tenant
POST   /api/v1/tenant/invite        → invite by email (future)
```

---

## Agent token routes (Connect Agents page)

The Connect Agents page generates MCP config. The Platform API mints the token that
goes into it.

```
GET    /api/v1/agent-tokens         → list active agent tokens for tenant
POST   /api/v1/agent-tokens         → mint a new agent JWT
DELETE /api/v1/agent-tokens/:id     → revoke (set expiry in DB, then JWT is rejected)
```

**`POST /api/v1/agent-tokens` request:**
```json
{
  "label": "cursor-laptop",
  "scopes": ["brain.read", "brain.write"],
  "expiresIn": "90d"
}
```

**Response:**
```json
{
  "id": "tok_...",
  "label": "cursor-laptop",
  "token": "eyJ...",
  "expiresAt": "2026-06-13T...",
  "mcpConfig": {
    "mcpServers": {
      "one-brain": {
        "url": "https://api.onebrain.ai/mcp",
        "headers": {
          "Authorization": "Bearer eyJ..."
        }
      }
    }
  }
}
```

The browser renders `mcpConfig` as JSON that the user copies into Cursor/Claude. This is
the entire connection between the web UI and the MCP server — no direct call from the
browser to MCP, just config generation.

---

## Web app changes

Replace hardcoded mock data in each page with `fetch()` calls:

| Page | API call |
|---|---|
| `DashboardHome.tsx` | `GET /api/v1/stats`, `GET /api/v1/events?limit=20` |
| `KnowledgeLibrary.tsx` | `GET /api/v1/artifacts?artifactType=doc` |
| `ConnectAgents.tsx` | `GET /api/v1/agent-tokens`, `POST /api/v1/agent-tokens` |
| `ProjectsScopes.tsx` | `GET /api/v1/projects` |
| `AuditTraces.tsx` | `GET /api/v1/events?limit=100` |
| `SettingsPage.tsx` | `GET /api/v1/tenant`, `GET /api/v1/tenant/members` |

Add:
- `src/lib/api.ts` — base `fetch` wrapper that injects `Authorization` header
- `src/context/AuthContext.tsx` — stores JWT, exposes `user`, `login()`, `logout()`
- `src/pages/SignIn.tsx` + `src/pages/SignUp.tsx` — call `POST /auth/signin|signup`
- Route guard on `/app/*` that redirects to `/signin` if no valid token

---

## CORS

Platform API must allow requests from the web app's origin:

```typescript
// In platform-service server.ts
res.setHeader("Access-Control-Allow-Origin", process.env.CORS_ORIGIN ?? "http://localhost:5173");
res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
```

---

## Environment variables

```bash
# platform-service
DATABASE_URL=postgresql://one_brain:one_brain@localhost:55432/one_brain
JWT_SECRET=<same secret as mcp-server and ingest-service>
PORT=3000
CORS_ORIGIN=http://localhost:5173   # in prod: https://app.onebrain.ai

# one-brain-web (Vite)
VITE_API_URL=http://localhost:3000  # in prod: https://api.onebrain.ai
```

---

## Implementation order

| Step | What | Effort |
|---|---|---|
| 1 | `011_users.up.sql` migration + Prisma model | ~30 min |
| 2 | `services/platform-service/` scaffold + `POST /auth/signup|signin` | ~2h |
| 3 | Dashboard read routes (`/api/v1/facts|decisions|tasks|events|stats`) | ~2h |
| 4 | Agent token routes + MCP config generation | ~1h |
| 5 | Web app: `AuthContext` + sign-in/sign-up pages + route guard | ~2h |
| 6 | Web app: replace mock data with real `fetch()` calls per page | ~2h |
| 7 | CORS config + end-to-end local test | ~1h |

**Total: ~1 day of focused work.**

---

## What is NOT in scope here

- Password reset / email verification (add later)
- Billing / Stripe (add later)
- SSO / OAuth (add later)
- MCP HTTP transport (the MCP server currently runs stdio; HTTP transport is a separate task)
- Connectors / passive ingestion (N7)
