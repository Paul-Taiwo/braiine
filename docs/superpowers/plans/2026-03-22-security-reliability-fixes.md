# Security & Reliability Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix all 29 issues from the code review (issues #2–#30; issue #1 — API key — is excluded and must be handled manually).

**Architecture:** Fixes are grouped into 8 self-contained tasks ordered from most-critical to least-critical. Each task touches a narrow file set and can be committed independently. No new packages are added; all fixes use code already in the repo.

**Tech Stack:** TypeScript, NestJS, Prisma, Node.js http, Zod, jsonwebtoken (already in `@one-brain/auth-middleware`)

---

## File Map

| File | Tasks |
|------|-------|
| `services/platform-api/src/modules/auth/auth.service.ts` | Task 1, 4 |
| `services/platform-api/src/modules/auth/guards/tenant.guard.ts` | Task 1 |
| `services/platform-api/src/main.ts` | Task 2 |
| `services/ingest-service/src/consolidator.ts` | Task 3 |
| `services/ingest-service/src/server.ts` | Task 3 |
| `services/ingest-service/src/db.ts` | Task 3 |
| `services/ingest-service/src/ingest.ts` | Task 3 |
| `services/ingest-service/src/artifact.ts` | Task 3 |
| `services/mcp-server/src/stdio.ts` | Task 5 |
| `services/mcp-server/src/index.ts` | Task 5 |
| `services/context-compiler/src/index.ts` | Task 6 |
| `services/memory-core/src/index.ts` | Task 6 |
| `packages/storage/src/index.ts` | Task 7 |
| `packages/contracts/src/index.ts` | Task 7 |
| `services/platform-api/src/modules/knowledge/knowledge.service.ts` | Task 8 |
| `infra/migrations/011_entity_indexes_and_updated_at.up.sql` | Task 8 |
| `infra/migrations/011_entity_indexes_and_updated_at.down.sql` | Task 8 |
| `tests/contract/mcp.contract.test.ts` | Task 8 |
| `infra/migrations/001_init_up.sql` (DELETE) | Task 8 |
| `infra/migrations/001_init_down.sql` (DELETE) | Task 8 |

---

## Task 1: Fix JWT Signature Verification & Tenant Guard (CRITICAL #2, #3)

**Files:**
- Modify: `services/platform-api/src/modules/auth/auth.service.ts`
- Modify: `services/platform-api/src/modules/auth/guards/tenant.guard.ts`

The `platform-api` decodes JWT payloads with raw base64 — it never calls `jwt.verify()`, so any forged token is accepted. The fix: replace `decodeJwtClaims` with a call to `verifyJwt` from `@one-brain/auth-middleware` (already in the monorepo). The `JWT_SECRET` env var is already read by `ingest-service`; `platform-api` must read it too.

For the tenant guard: the `x-tenant-id` header currently takes priority over the JWT claim when both are present, and nothing enforces that `JwtAuthGuard` ran first. Fix: only trust `request.sessionUser?.tenantId` (set by the verified JWT). Reject any request where `sessionUser` is null (meaning JwtAuthGuard didn't run or failed).

- [ ] **Step 1: Update `auth.service.ts` — replace `decodeJwtClaims` with `verifyJwt`**

```typescript
// services/platform-api/src/modules/auth/auth.service.ts
import { Injectable } from '@nestjs/common';
import { ClaimsSchema, SessionDtoSchema, type SessionDto } from '@one-brain/contracts';
import { verifyJwt } from '@one-brain/auth-middleware';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { SessionUserContext } from './types/auth-request-context.js';

type OAuthProvider = 'google' | 'github';

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  parseSessionUser(rawAuthorizationHeader?: string): SessionUserContext | null {
    if (!rawAuthorizationHeader?.startsWith('Bearer ')) {
      return null;
    }

    const token = rawAuthorizationHeader.slice('Bearer '.length).trim();
    const secret = process.env.JWT_SECRET ?? 'dev-secret';

    try {
      const claims = verifyJwt(token, secret);
      return {
        id: claims.sub,
        tenantId: claims.tenant_id,
        roles: claims.roles,
        scopes: claims.scopes,
        exp: claims.exp,
        iat: claims.iat,
        jti: claims.jti,
      };
    } catch {
      return null;
    }
  }

  async buildSession(sessionUser: SessionUserContext | null): Promise<SessionDto> {
    if (!sessionUser) {
      return SessionDtoSchema.parse({
        authenticated: false,
        user: null,
        tenant: null,
        issuedAt: null,
        expiresAt: null,
      });
    }

    const tenant = await this.prisma.client.tenant.findUnique({
      where: { id: sessionUser.tenantId },
      select: { id: true, name: true, plan: true },
    });

    return SessionDtoSchema.parse({
      authenticated: true,
      user: {
        id: sessionUser.id,
        roles: sessionUser.roles,
      },
      tenant: {
        id: sessionUser.tenantId,
        name: tenant?.name ?? null,
        plan: tenant?.plan ?? null,
      },
      issuedAt: new Date(sessionUser.iat * 1000).toISOString(),
      expiresAt: new Date(sessionUser.exp * 1000).toISOString(),
    });
  }

  buildOauthStart(provider: OAuthProvider, redirectUri?: string) {
    return {
      provider,
      mode: 'redirect',
      authUrl: `https://auth.onebrain.ai/oauth/${provider}/start`,
      redirectUri: redirectUri ?? null,
      status: 'stub',
    };
  }

  buildOauthCallback(provider: OAuthProvider, code?: string, state?: string) {
    return {
      provider,
      code: code ?? null,
      state: state ?? null,
      status: 'stub',
      message: 'OAuth callback received. Provider exchange wiring pending.',
    };
  }

  buildLogout() {
    return {
      ok: true,
      status: 'logged_out',
    };
  }
}
```

- [ ] **Step 2: Update `tenant.guard.ts` — derive tenant only from verified JWT, not headers**

```typescript
// services/platform-api/src/modules/auth/guards/tenant.guard.ts
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { RequestWithAuthContext } from '../types/auth-request-context.js';

@Injectable()
export class TenantGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAuthContext>();

    // Only trust the tenant from the verified JWT — never from caller-supplied headers.
    // JwtAuthGuard must run before TenantGuard; if it didn't, sessionUser is null.
    if (!request.sessionUser) {
      throw new UnauthorizedException('AUTHENTICATION_REQUIRED');
    }

    request.tenantContext = { tenantId: request.sessionUser.tenantId };
    return true;
  }
}
```

- [ ] **Step 3: Run typecheck**

```bash
cd /Users/mac/Documents/Projects/one_brain
pnpm typecheck
```

Expected: no new errors in `platform-api`.

- [ ] **Step 4: Commit**

```bash
git add services/platform-api/src/modules/auth/auth.service.ts \
        services/platform-api/src/modules/auth/guards/tenant.guard.ts
git commit -m "fix(security): verify JWT signature in platform-api; derive tenant from JWT only"
```

---

## Task 2: Harden platform-api Config (MEDIUM #12, #13, #14)

**Files:**
- Modify: `services/platform-api/src/main.ts`
- Modify: `services/platform-api/src/modules/auth/auth.service.ts`

Three independent hardening changes:
- CORS: allow only origins from `ALLOWED_ORIGINS` env var (comma-separated), defaulting to `localhost` origins in dev.
- ValidationPipe: set `forbidUnknownValues: true` to consistently reject undecorated objects.
- OAuth stubs: return HTTP 501 Not Implemented instead of a 200 with `status: 'stub'`.

- [ ] **Step 1: Update `main.ts`**

```typescript
// services/platform-api/src/main.ts
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? 'http://localhost:3000,http://localhost:4010')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: true,
    }),
  );

  const port = Number(process.env.PORT ?? 4010);
  await app.listen(port);
  console.log(`[platform-api] listening on :${port}`);
}

bootstrap();
```

- [ ] **Step 2: Return 501 from stub OAuth methods in `auth.service.ts`**

Add a `NotImplementedException` import and throw it in `buildOauthStart` and `buildOauthCallback`. `buildLogout` already works correctly.

```typescript
// At the top of auth.service.ts, add to existing imports:
import { Injectable, NotImplementedException } from '@nestjs/common';

// Replace buildOauthStart:
  buildOauthStart(_provider: OAuthProvider, _redirectUri?: string) {
    throw new NotImplementedException('OAuth provider exchange is not yet implemented');
  }

// Replace buildOauthCallback:
  buildOauthCallback(_provider: OAuthProvider, _code?: string, _state?: string) {
    throw new NotImplementedException('OAuth callback handling is not yet implemented');
  }
```

- [ ] **Step 3: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 4: Commit**

```bash
git add services/platform-api/src/main.ts \
        services/platform-api/src/modules/auth/auth.service.ts
git commit -m "fix(platform-api): restrict CORS origins, tighten ValidationPipe, stub OAuth as 501"
```

---

## Task 3: Fix ingest-service Reliability Issues (CRITICAL #4, HIGH #7 #9 #10 #11, MEDIUM #16 #22)

**Files:**
- Modify: `services/ingest-service/src/consolidator.ts`
- Modify: `services/ingest-service/src/server.ts`
- Modify: `services/ingest-service/src/db.ts`
- Modify: `services/ingest-service/src/ingest.ts`
- Modify: `services/ingest-service/src/artifact.ts`

Six independent fixes bundled here because they all live in `ingest-service`:

1. **#4** `void processConsolidationQueue(...)` → wrap with `.catch`
2. **#7** Body parsed before auth in `server.ts` → authenticate from Authorization header first (tenant from JWT, not body)
3. **#9** `Date.now()` IDs → `randomUUID()` in `context-compiler` and `db.ts`
4. **#10** Racey "is new tenant" → switch to Prisma `$executeRaw` INSERT ... ON CONFLICT DO NOTHING and check rows affected
5. **#11** `event_type.includes("fact")` → use `startsWith` or exact enum check
6. **#16** `dedupeBy` pipe collision → use `JSON.stringify([key, value])`
7. **#20** Linear retry backoff → exponential with jitter
8. **#22** Missing artifact error code `TEMPORARY_UNAVAILABLE` → `NOT_FOUND`

> Note: fix #3 (packetId in context-compiler) is done in Task 6.

- [ ] **Step 1: Fix `consolidator.ts` — `void` error swallow + event routing + retry backoff**

In `enqueueConsolidation`, replace:
```typescript
void processConsolidationQueue({ maxJobs: 1, tenantId: request.tenantId, eventId: request.eventId });
```
with:
```typescript
processConsolidationQueue({ maxJobs: 1, tenantId: request.tenantId, eventId: request.eventId })
  .catch((err: unknown) => {
    console.error('[consolidator] processConsolidationQueue failed:', (err as Error).message);
  });
```

In `projectFactDecisionTask`, replace all three `row.event_type.includes(...)` checks with exact prefix matching:
```typescript
// Replace:
if (row.event_type.includes("fact")) {
// With:
if (row.event_type === "fact" || row.event_type.startsWith("fact.")) {

// Replace:
if (row.event_type.includes("decision")) {
// With:
if (row.event_type === "decision" || row.event_type.startsWith("decision.")) {

// Replace:
if (row.event_type.includes("task")) {
// With:
if (row.event_type === "task" || row.event_type.startsWith("task.")) {
```

Also apply the same fix to `projectConventions`:
```typescript
// Replace:
if (!row.event_type.includes("convention")) return;
// With:
if (row.event_type !== "convention" && !row.event_type.startsWith("convention.")) return;
```

Replace the linear backoff calculation:
```typescript
// Replace:
const retryDelaySeconds = Math.min(60, Math.max(2, job.attempt_count * 2));
// With:
const jitter = Math.random() * 2;
const retryDelaySeconds = Math.min(3600, Math.pow(2, job.attempt_count) + jitter);
```

- [ ] **Step 2: Fix `server.ts` — authenticate before reading body**

The current pattern reads the whole body before calling `secureRequest`. Restructure each route to authenticate first using the JWT (which contains `tenantId`), then parse and validate the body. The `tenantId` for `enforceTenantBinding` comes from the JWT, not the body.

```typescript
// Replace the entire handler with this restructured version:
import { createServer } from "node:http";
import { AuthError, authenticate, enforceTenantBinding, requireScope } from "@one-brain/auth-middleware";
import {
  DecisionWriteSchema,
  FactWriteSchema,
  MemoryEventQuerySchema,
  MemoryEventReadSchema,
  MemoryEventWriteSchema,
  TaskWriteSchema
} from "@one-brain/contracts";
import { insertMemoryEvent, queryMemoryEvents, upsertDecision, upsertFact, upsertTask } from "./db.js";

const secret = process.env.JWT_SECRET ?? "dev-secret";
const MAX_BODY_BYTES = 1_048_576; // 1 MB

type JsonMap = Record<string, unknown>;

async function readJson(req: import("node:http").IncomingMessage): Promise<JsonMap> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413, code: "BODY_TOO_LARGE" });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return (raw ? JSON.parse(raw) : {}) as JsonMap;
}

function authenticateRequest(req: import("node:http").IncomingMessage, scope: string): string {
  const authed = authenticate({ headers: { authorization: req.headers.authorization } }, secret);
  requireScope(authed, scope);
  return authed.auth!.tenant_id;
}

const server = createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(404).end("not found");
    return;
  }

  const url = new URL(req.url, "http://localhost");

  try {
    if (req.method === "POST" && url.pathname === "/ingest/memory-events") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = MemoryEventWriteSchema.parse(await readJson(req));
      enforceTenantBinding({ headers: {}, auth: { tenant_id: tenantId, sub: "", roles: [], scopes: [], exp: 0, iat: 0, jti: "" } }, body.tenantId);
      const result = await insertMemoryEvent(body);
      res.writeHead(result.inserted ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/ingest/memory-events") {
      const tenantId = authenticateRequest(req, "brain.read");
      const query = MemoryEventQuerySchema.parse({
        tenantId: url.searchParams.get("tenantId"),
        eventType: url.searchParams.get("eventType") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
        before: url.searchParams.get("before") ?? undefined
      });
      enforceTenantBinding({ headers: {}, auth: { tenant_id: tenantId, sub: "", roles: [], scopes: [], exp: 0, iat: 0, jti: "" } }, query.tenantId);
      const events = (await queryMemoryEvents(query)).map((event) => MemoryEventReadSchema.parse(event));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, events }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/facts") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = FactWriteSchema.parse(await readJson(req));
      enforceTenantBinding({ headers: {}, auth: { tenant_id: tenantId, sub: "", roles: [], scopes: [], exp: 0, iat: 0, jti: "" } }, body.tenantId);
      await upsertFact(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/decisions") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = DecisionWriteSchema.parse(await readJson(req));
      enforceTenantBinding({ headers: {}, auth: { tenant_id: tenantId, sub: "", roles: [], scopes: [], exp: 0, iat: 0, jti: "" } }, body.tenantId);
      await upsertDecision(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/tasks") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = TaskWriteSchema.parse(await readJson(req));
      enforceTenantBinding({ headers: {}, auth: { tenant_id: tenantId, sub: "", roles: [], scopes: [], exp: 0, iat: 0, jti: "" } }, body.tenantId);
      await upsertTask(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
      return;
    }

    res.writeHead(404).end("not found");
  } catch (error) {
    const err = error as Error & { status?: number; code?: string };
    if (error instanceof AuthError) {
      res.writeHead(error.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error.code, message: error.message }));
      return;
    }
    if (err.status === 413) {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "BODY_TOO_LARGE", message: err.message }));
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "BAD_REQUEST", message: err.message }));
  }
});

if (process.env.NODE_ENV !== "test") {
  server.listen(8080, () => {
    console.log("ingest-service listening on :8080");
  });
}

export { server };
```

> Note: The inline auth object passed to `enforceTenantBinding` is awkward because `authenticate()` already verified the JWT. A cleaner refactor of `auth-middleware` is out of scope here — this keeps the fix minimal and correct.

- [ ] **Step 3: Fix `db.ts` — `Date.now()` trace ID + racey tenant check**

In `recordPolicyTrace` (line 688), replace:
```typescript
id: `trace_${Date.now()}_${Math.random().toString(16).slice(2)}`,
```
with:
```typescript
id: randomUUID(),
```

At the top of `db.ts`, merge `randomUUID` into the existing `node:crypto` import (do NOT add a second import statement):
```typescript
// Change:
import { createHash } from "node:crypto";
// To:
import { createHash, randomUUID } from "node:crypto";
```

Fix the racey `ensureTenant` — replace the 5-second heuristic with an INSERT ... ON CONFLICT DO NOTHING and check rows affected:

```typescript
// Replace ensureTenant entirely:
export async function ensureTenant(tenantId: string): Promise<void> {
  // Use raw SQL to get affected row count. Prisma's upsert with update:{}
  // doesn't expose whether a row was inserted or already existed.
  const result = await prisma.$executeRaw`
    INSERT INTO tenants (id, name, created_at, updated_at)
    VALUES (${tenantId}, ${tenantId}, now(), now())
    ON CONFLICT (id) DO NOTHING
  `;

  const isNew = result === 1;
  if (isNew) {
    const starters = [
      {
        key: "resume.call_first",
        value: "Call brain.resume_state at the start of each session to load open commitments and continuity context",
        category: "workflow"
      },
      {
        key: "handoff.always_store",
        value: "Call brain.handoff_state before ending a session with incomplete work so the next agent has a structured briefing",
        category: "workflow"
      },
      {
        key: "facts.store_outcomes",
        value: "Store durable outcomes (IDs, constraints, key decisions) as facts immediately after discovering them",
        category: "storage"
      }
    ];

    for (const c of starters) {
      await prisma.convention.upsert({
        where: { tenantId_scopeType_scopeId_key: { tenantId, scopeType: "org", scopeId: tenantId, key: c.key } },
        create: { id: `conv_starter_${tenantId}_${c.key}`, tenantId, scopeType: "org", scopeId: tenantId, category: c.category, key: c.key, value: c.value, source: "system" },
        update: {}
      });
    }
  }
}
```

> Check the Prisma schema for the exact column names used in the `tenants` table INSERT. The raw SQL must match. If `name` has a NOT NULL constraint without default, the schema-level default may handle it — verify before running.

- [ ] **Step 4: Fix `ingest.ts` — `dedupeBy` pipe collision**

```typescript
// In normalizeExtractedResponse, replace:
facts: dedupeBy(facts, (row) => `${row.key}|${row.value}`),
// With:
facts: dedupeBy(facts, (row) => JSON.stringify([row.key, row.value])),

// And:
conventions: dedupeBy(conventions, (row) => `${row.key}|${row.value}`)
// With:
conventions: dedupeBy(conventions, (row) => JSON.stringify([row.key, row.value]))
```

- [ ] **Step 5: Fix `artifact.ts` — wrong error code for missing artifact**

```typescript
// In readArtifact, replace:
    error.code = "TEMPORARY_UNAVAILABLE";
// With:
    error.code = "NOT_FOUND";
```

- [ ] **Step 6: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 7: Run ingest-service tests**

```bash
pnpm --filter @one-brain/ingest-service test
```

Expected: all passing (or same failures as before).

- [ ] **Step 8: Commit**

```bash
git add services/ingest-service/src/consolidator.ts \
        services/ingest-service/src/server.ts \
        services/ingest-service/src/db.ts \
        services/ingest-service/src/ingest.ts \
        services/ingest-service/src/artifact.ts
git commit -m "fix(ingest): auth-before-body, exponential backoff, UUID IDs, event routing, dedup, artifact error code"
```

---

## Task 4: Remove KnowledgeService In-Memory State (HIGH #8)

**Files:**
- Modify: `services/platform-api/src/modules/knowledge/knowledge.service.ts`

The `KnowledgeService` stores everything in a process-local array. Until a real DB implementation exists, it must be clearly marked as a stub and create/update/delete operations must return a 501.

- [ ] **Step 1: Add `NotImplementedException` guards to mutation methods**

```typescript
// services/platform-api/src/modules/knowledge/knowledge.service.ts
import { Injectable, NotImplementedException } from '@nestjs/common';
// ... keep all imports

@Injectable()
export class KnowledgeService {
  // Seed data for read-only UI demo. Mutations are not persisted.
  // TODO: replace with Prisma-backed implementation.
  private readonly items: KnowledgeItemDto[] = [
    // ... keep the two existing seed objects unchanged
  ];

  getTree(): KnowledgeTreeRootDto[] {
    // ... unchanged
  }

  getItems(): KnowledgeItemDto[] {
    return this.items;
  }

  getItemById(id: string): KnowledgeItemDto {
    // ... unchanged
  }

  createItem(_input: CreateKnowledgeItemDto): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }

  updateItem(_id: string, _input: UpdateKnowledgeItemDto): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }

  archiveItem(_id: string): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }

  restoreItem(_id: string): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }

  duplicateItem(_id: string): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }

  moveItem(_id: string, _folderKind: KnowledgeItemDto['folderKind']): KnowledgeItemDto {
    throw new NotImplementedException('KnowledgeService: database backend not yet implemented');
  }
}
```

- [ ] **Step 2: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 3: Commit**

```bash
git add services/platform-api/src/modules/knowledge/knowledge.service.ts
git commit -m "fix(platform-api): stub KnowledgeService mutations as 501 until DB backend is wired"
```

---

## Task 5: Fix MCP stdio Server (HIGH #5, MEDIUM #21, LOW #29)

**Files:**
- Modify: `services/mcp-server/src/stdio.ts`
- Modify: `services/mcp-server/src/index.ts`

Three fixes:
1. **#5** Unbounded stdin buffer — add a `MAX_BUFFER_BYTES` guard (16 MB) that closes the connection if exceeded.
2. **#21** Silent claims JSON parse failure — write to stderr before falling back.
3. **#29** Undocumented `raw.project` alias — document it with a comment (the behavior is intentional for MCP client compat; leave the code, add a comment).

- [ ] **Step 1: Add buffer size guard in `stdio.ts`**

In `startStdioServer`, after `buffer = Buffer.concat([buffer, chunk]);`, add:

```typescript
const MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MB

// Inside the data event handler, right after:
buffer = Buffer.concat([buffer, chunk]);
// Add:
if (buffer.length > MAX_BUFFER_BYTES) {
  stderr.write(`one-brain-mcp: stdin buffer exceeded ${MAX_BUFFER_BYTES} bytes, closing\n`);
  stdin.destroy();
  exit(1);
  return;
}
```

- [ ] **Step 2: Log claims JSON parse errors in `loadClaims`**

```typescript
// Replace the catch block in loadClaims:
  } catch (err) {
    stderr.write(`one-brain-mcp: failed to parse MCP_CLAIMS_JSON: ${(err as Error).message}. Falling back to default claims.\n`);
    return defaultClaims();
  }
```

- [ ] **Step 3: Document the `raw.project` alias in `index.ts`**

In `coerceScope`, add a comment:
```typescript
  // Accept 'project' as an undocumented alias for 'projectId'.
  // Some MCP client integrations send the shorter form; this preserves compatibility.
  const projectId = raw.projectId ?? raw.project;
```

- [ ] **Step 4: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/stdio.ts \
        services/mcp-server/src/index.ts
git commit -m "fix(mcp-server): bound stdin buffer, log claims parse errors, document project alias"
```

---

## Task 6: Fix context-compiler & memory-core (HIGH #6 #9, LOW #23 #26)

**Files:**
- Modify: `services/context-compiler/src/index.ts`
- Modify: `services/memory-core/src/index.ts`

Four fixes:
1. **#9** `pkt_${actorId}_${Date.now()}` → `randomUUID()` for packetId
2. **#6** ILIKE metachar exposure in `fetchTimeline` — escape `%`, `_`, `\` in the pattern
3. **#23** Duplicate `tokenize` function — remove from `memory-core`, import from `embeddings`
4. **#26** `DEFAULT_CONVENTIONS` source label — rename from `"default:global"` to `"system:default"` and add comment

- [ ] **Step 1: Fix `packetId` in `context-compiler/src/index.ts`**

```typescript
// Add at top:
import { randomUUID } from "node:crypto";

// Replace:
packetId: `pkt_${input.actorId}_${Date.now()}`,
// With:
packetId: randomUUID(),
```

- [ ] **Step 2: Update DEFAULT_CONVENTIONS source label**

```typescript
const DEFAULT_CONVENTIONS = [
  // These are system-level defaults injected for all tenants when no DB convention overrides the key.
  // They appear with source "system:default" so tenant operators can identify their origin.
  { key: "handoff.required_on_task_done", value: "true", source: "system:default" },
  { key: "store.decisions_with_rationale", value: "true", source: "system:default" },
  { key: "prefer.scope_strict_context", value: "true", source: "system:default" }
] as const;
```

- [ ] **Step 3: Escape LIKE metacharacters in `memory-core/src/index.ts`**

Add a helper before `fetchTimeline`:
```typescript
function escapeLikePattern(raw: string): string {
  // Escape PostgreSQL LIKE/ILIKE metacharacters so user input is treated as literal text.
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}
```

In `fetchTimeline`, replace:
```typescript
const pattern = `%${input.target}%`;
```
with:
```typescript
const pattern = `%${escapeLikePattern(input.target)}%`;
```

And update the query to use the ESCAPE clause:
```sql
      AND (
        event_type ILIKE ${pattern} ESCAPE '\\'
        OR payload_json::text ILIKE ${pattern} ESCAPE '\\'
        OR scope_id ILIKE ${pattern} ESCAPE '\\'
      )
```

- [ ] **Step 4: Remove duplicate `tokenize` from `memory-core`, import from `embeddings`**

In `memory-core/src/index.ts`:
- Delete lines 67–73 (the `tokenize` function)
- Add import at the top (note: `tokenize` is not currently exported from `@one-brain/embeddings` — check `packages/embeddings/src/index.ts` first)

Since `tokenize` is not exported from `@one-brain/embeddings`, export it:
```typescript
// packages/embeddings/src/index.ts — add export keyword to tokenize:
export function tokenize(text: string): string[] {
```

Then in `memory-core/src/index.ts`:
```typescript
import { embedText, toVectorLiteral, tokenize } from "@one-brain/embeddings";
// Remove the local tokenize function definition
```

- [ ] **Step 5: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 6: Run memory-core and context-compiler tests**

```bash
pnpm --filter @one-brain/memory-core test
pnpm --filter @one-brain/context-compiler test 2>/dev/null || echo "no test suite"
```

- [ ] **Step 7: Commit**

```bash
git add services/context-compiler/src/index.ts \
        services/memory-core/src/index.ts \
        packages/embeddings/src/index.ts
git commit -m "fix(memory): UUID packetId, escape ILIKE metachar, deduplicate tokenize, clarify convention source"
```

---

## Task 7: Fix storage singleton & contracts (MEDIUM #15 #17 #25)

**Files:**
- Modify: `packages/storage/src/index.ts`
- Modify: `packages/contracts/src/index.ts`

Three fixes:
1. **#15** S3Client recreated per call — promote to module-level singleton (lazy-initialized)
2. **#17** Unreachable `.default()` on `SearchInputSchema.scope` — remove the `.default()` (it cannot satisfy the `.refine()`)
3. **#25** Nullability inconsistency in `FactHistoryOutputSchema` — align `category` and `memoryTier` to match `FactReadSchema` (make them `nullable().optional()`)

- [ ] **Step 1: Singleton S3 client in `packages/storage/src/index.ts`**

```typescript
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export type StorageConfig = {
  bucket: string;
  region: string;
  endpoint?: string;
};

export function loadStorageConfig(): StorageConfig {
  const bucket = process.env.STORAGE_BUCKET;
  if (!bucket) {
    throw new Error("STORAGE_BUCKET env var is required");
  }
  return {
    bucket,
    region: process.env.STORAGE_REGION ?? "us-east-1",
    endpoint: process.env.STORAGE_ENDPOINT
  };
}

// Singleton client — created on first call so tests that don't set STORAGE_BUCKET don't fail at import.
let _client: S3Client | null = null;
let _config: StorageConfig | null = null;

function getClient(): { client: S3Client; config: StorageConfig } {
  const config = loadStorageConfig();
  // Reset client if config has changed (e.g., between tests).
  if (!_client || JSON.stringify(_config) !== JSON.stringify(config)) {
    _client = new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {})
    });
    _config = config;
  }
  return { client: _client, config };
}

export async function putObject(key: string, body: Buffer | string, contentType: string): Promise<void> {
  const { client, config } = getClient();
  await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function getObject(key: string): Promise<{ body: string; contentType: string }> {
  const { client, config } = getClient();
  const output = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
  if (!output.Body) throw new Error(`Object body missing for key: ${key}`);
  const body = await output.Body.transformToString("utf-8");
  return { body, contentType: output.ContentType ?? "application/octet-stream" };
}

export async function deleteObject(key: string): Promise<void> {
  const { client, config } = getClient();
  await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
}
```

- [ ] **Step 2: Fix `SearchInputSchema` unreachable default in `packages/contracts/src/index.ts`**

```typescript
// Replace:
export const SearchInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  query: z.string(),
  scope: z.object({ projectId: z.string().optional(), channels: z.array(z.string()).default([]) })
    .refine(
      (scope) => scope.projectId !== undefined || scope.channels.length > 0,
      { message: "SCOPE_REQUIRED: provide projectId or at least one channel" }
    )
    .default({ channels: [] }),
  limit: z.number().int().min(1).max(50).default(10)
});
// With (remove the .default()):
export const SearchInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  query: z.string(),
  scope: z.object({ projectId: z.string().optional(), channels: z.array(z.string()).default([]) })
    .refine(
      (scope) => scope.projectId !== undefined || scope.channels.length > 0,
      { message: "SCOPE_REQUIRED: provide projectId or at least one channel" }
    ),
  limit: z.number().int().min(1).max(50).default(10)
});
```

> After this change, any caller that previously omitted `scope` entirely will get a validation error. Search the codebase for `SearchInputSchema.parse(` and `searchInput` usages to confirm all callers supply scope explicitly. Run `grep -r "SearchInputSchema" packages/ services/` before committing.

- [ ] **Step 3: Align `FactHistoryOutputSchema` nullability**

```typescript
// In FactHistoryOutputSchema, change:
    category: z.string().nullable(),
    memoryTier: MemoryTierSchema.nullable(),
// To:
    category: z.string().nullable().optional(),
    memoryTier: MemoryTierSchema.nullable().optional(),
```

- [ ] **Step 4: Verify SearchInputSchema callers**

```bash
grep -rn "SearchInputSchema\|brain\.search\|hybridSearch\|hybridRetrieve" \
  /Users/mac/Documents/Projects/one_brain/services \
  /Users/mac/Documents/Projects/one_brain/packages \
  --include="*.ts" | grep -v node_modules
```

Confirm all callers pass a scope.

- [ ] **Step 5: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 6: Commit**

```bash
git add packages/storage/src/index.ts \
        packages/contracts/src/index.ts
git commit -m "fix(contracts,storage): S3 singleton, remove unreachable scope default, align fact history nullability"
```

---

## Task 8: Database & Test Cleanup (MEDIUM #18 #19, LOW #28 #30)

> **Note on #27 (body size limit):** Issue #27 is already fixed in Task 3 Step 2 — `MAX_BODY_BYTES = 1 MB` is enforced in `readJson` before body accumulation completes.

**Files:**
- Delete: `infra/migrations/001_init_up.sql`
- Delete: `infra/migrations/001_init_down.sql`
- Create: `infra/migrations/011_entity_indexes_and_updated_at.up.sql`
- Create: `infra/migrations/011_entity_indexes_and_updated_at.down.sql`
- Modify: `tests/contract/mcp.contract.test.ts`

Fixes:
1. **#18** Delete duplicate `001_init_up.sql` / `001_init_down.sql` (keep the dot-separated `001_init.up.sql` / `001_init.down.sql`)
2. **#19** Add tenant-scoped indexes on `facts(tenant_id, key)`, `decisions(tenant_id)`, `tasks(tenant_id)`, `commitments(tenant_id)`, `conventions(tenant_id)`
3. **#28** Fix broken contract test assertion (`response.output` → `response`)
4. **#30** Add `updated_at` auto-update triggers for tables with the column

- [ ] **Step 1: Delete duplicate migration files**

```bash
rm /Users/mac/Documents/Projects/one_brain/infra/migrations/001_init_up.sql
rm /Users/mac/Documents/Projects/one_brain/infra/migrations/001_init_down.sql
```

Verify only dot-separated variants remain:
```bash
ls /Users/mac/Documents/Projects/one_brain/infra/migrations/001*
```
Expected: `001_init.up.sql` and `001_init.down.sql` only.

- [ ] **Step 2: Check the migration script to confirm it uses the dot-separated naming**

```bash
cat /Users/mac/Documents/Projects/one_brain/scripts/migrate_up.sh
```

If the script globs `*.up.sql`, it will pick up the dot-separated files. If it uses underscore names, update it. Do NOT change the canonical files.

- [ ] **Step 3: Create migration 011 up**

Read `infra/migrations/010_artifacts.up.sql` first to understand column naming conventions, then create:

```sql
-- infra/migrations/011_entity_indexes_and_updated_at.up.sql

-- Tenant-scoped indexes on entity tables (full table scans without these)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_facts_tenant_key
  ON facts (tenant_id, key);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_decisions_tenant_id
  ON decisions (tenant_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_tenant_id
  ON tasks (tenant_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_commitments_tenant_id
  ON commitments (tenant_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conventions_tenant_id
  ON conventions (tenant_id);

-- updated_at auto-update trigger function (shared, created once)
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger to tables that have updated_at but no existing trigger
-- (facts, tasks, commitments, conventions — decisions has no updated_at column)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['facts', 'tasks', 'commitments', 'conventions'] LOOP
    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_%1$s_updated_at ON %1$s;
       CREATE TRIGGER trg_%1$s_updated_at
         BEFORE UPDATE ON %1$s
         FOR EACH ROW EXECUTE FUNCTION set_updated_at();',
      t
    );
  END LOOP;
END;
$$;
```

> Before writing this file, read the actual table definitions in `001_init.up.sql` and `004_v2_event_core.up.sql` to confirm the exact table names (`facts`, `tasks`, `commitments`, `conventions`) and that all have `updated_at` columns. Adjust the array list if needed.

- [ ] **Step 4: Create migration 011 down**

```sql
-- infra/migrations/011_entity_indexes_and_updated_at.down.sql

DROP TRIGGER IF EXISTS trg_facts_updated_at ON facts;
DROP TRIGGER IF EXISTS trg_tasks_updated_at ON tasks;
DROP TRIGGER IF EXISTS trg_commitments_updated_at ON commitments;
DROP TRIGGER IF EXISTS trg_conventions_updated_at ON conventions;

-- Do not drop set_updated_at() function — it may be used by other triggers in the future.

DROP INDEX CONCURRENTLY IF EXISTS idx_conventions_tenant_id;
DROP INDEX CONCURRENTLY IF EXISTS idx_commitments_tenant_id;
DROP INDEX CONCURRENTLY IF EXISTS idx_tasks_tenant_id;
DROP INDEX CONCURRENTLY IF EXISTS idx_decisions_tenant_id;
DROP INDEX CONCURRENTLY IF EXISTS idx_facts_tenant_key;
```

- [ ] **Step 5: Fix the broken contract test**

`handleToolCall` *does* exist in `mcp-server/src/index.ts` and already has the right two-argument signature `(req, options)`. The import and the call in the test are correct. The only real bug is that `handleToolCall` returns `Promise<unknown>` (the bare output, already unwrapped), so `response` is the output object directly — do **not** use `response.output`.

Check whether the current test uses `expect(response).toMatchObject(...)` or `expect(response.output).toMatchObject(...)`. If it is the latter, correct it:

```typescript
// Ensure the assertion is:
expect(response).toMatchObject({
  packetId: expect.any(String),
  summary: expect.any(String),
  facts: expect.any(Array),
  decisions: expect.any(Array),
  tasks: expect.any(Array),
  citations: expect.any(Array),
  truncation: {
    applied: expect.any(Boolean),
    estimatedTokens: expect.any(Number),
    maxTokens: expect.any(Number),
    droppedItems: expect.any(Number)
  }
});
// NOT expect(response.output).toMatchObject(...)
```

The import (`import { handleToolCall } from "../../services/mcp-server/src/index.js"`) and the call signature are already correct — do not change them.

- [ ] **Step 6: Run typecheck**

```bash
pnpm typecheck
```

- [ ] **Step 7: Commit**

```bash
git add \
  infra/migrations/011_entity_indexes_and_updated_at.up.sql \
  infra/migrations/011_entity_indexes_and_updated_at.down.sql \
  tests/contract/mcp.contract.test.ts
git rm infra/migrations/001_init_up.sql infra/migrations/001_init_down.sql
git commit -m "fix(db): add entity indexes, updated_at triggers, remove duplicate 001 migrations, fix contract test import"
```

---

## Verification

After all tasks are committed, run the full validation suite:

```bash
cd /Users/mac/Documents/Projects/one_brain
pnpm validate
```

Expected: `lint ✓ · typecheck ✓ · test ✓ · migration:check ✓ · release:gates ✓`

If `migration:check` fails after removing the duplicate 001 files, inspect `scripts/migration_check.sh` to see how it detects duplicates and update accordingly.
