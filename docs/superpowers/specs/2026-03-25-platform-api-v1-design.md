# Platform API V1 Design Spec

**Date:** 2026-03-25
**Owner:** Paul
**Status:** Approved

---

## Purpose

Replace all stub/hardcoded implementations in `services/platform-api` with real database-backed endpoints. This powers the web app (`one-brain-web`) with auth, dashboard, knowledge management, settings, agent connection, and billing.

---

## Data Model Changes

Six new Prisma models added to `packages/db/prisma/schema.prisma`.

### Existing Model Changes

**Fact, Decision, Task** — these models currently lack `scopeType`/`scopeId` columns. The Knowledge tree requires scope-based grouping. Rather than adding scope columns to these tables (which would require backfilling and changing all write paths), scope is **derived** at query time:

- **"Mine" (individual):** `storedBy = userId` (facts, decisions, tasks all have `storedBy`)
- **"Team" (project):** `projectId IS NOT NULL` and `projectId` is in user's accessible projects
- **"Org":** everything in the tenant not matching "Mine" or "Team" (fallback)

This avoids schema changes to existing tables. Conventions and Artifacts already have `scopeType`/`scopeId` and are queried directly.

**Tenant** — add relations only (no column changes):
```prisma
// Add to existing Tenant model:
memberships    UserTenantMembership[]
apiKeys        ApiKey[]
subscription   Subscription?
usageRecords   UsageRecord[]
```

**Tenant `id` generation** — existing Tenant uses caller-supplied IDs (no `@default`). For new tenants created during OAuth signup, the Platform API generates a UUID before insert to match this pattern.

### New Models

#### User

The human identity. Created on first OAuth login.

```prisma
model User {
  id        String   @id @default(uuid())
  email     String   @unique
  name      String?
  avatarUrl String?  @map("avatar_url")
  status    String   @default("active") // active | inactive
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @default(now()) @updatedAt @map("updated_at")

  oauthAccounts         OAuthAccount[]
  tenantMemberships     UserTenantMembership[]
  apiKeys               ApiKey[]

  @@map("users")
}
```

#### OAuthAccount

Links OAuth providers to users. Supports multiple providers per user (Google + GitHub on same account).

```prisma
model OAuthAccount {
  id                String   @id @default(uuid())
  userId            String   @map("user_id")
  provider          String   // google | github
  providerAccountId String   @map("provider_account_id")
  accessTokenEnc    String?  @map("access_token_enc") // AES-256-GCM encrypted
  refreshTokenEnc   String?  @map("refresh_token_enc") // AES-256-GCM encrypted
  createdAt         DateTime @default(now()) @map("created_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([provider, providerAccountId])
  @@index([userId], map: "idx_oauth_accounts_user")
  @@map("oauth_accounts")
}
```

#### UserTenantMembership

Connects users to tenants with roles.

```prisma
model UserTenantMembership {
  id        String   @id @default(uuid())
  userId    String   @map("user_id")
  tenantId  String   @map("tenant_id")
  role      String   @default("owner") // owner | admin | member
  createdAt DateTime @default(now()) @map("created_at")

  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@unique([userId, tenantId])
  @@index([tenantId], map: "idx_user_tenant_memberships_tenant")
  @@map("user_tenant_memberships")
}
```

#### ApiKey

Real API keys for agent connections. Key is shown once on creation, stored as SHA-256 hash.

```prisma
model ApiKey {
  id        String    @id @default(uuid())
  tenantId  String    @map("tenant_id")
  userId    String    @map("user_id")
  name      String
  keyPrefix String    @map("key_prefix") // ob_live_xxxx (first 12 chars)
  hashedKey String    @map("hashed_key") // SHA-256 of full key
  lastUsedAt DateTime? @map("last_used_at")
  revokedAt DateTime?  @map("revoked_at")
  createdAt DateTime  @default(now()) @map("created_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([hashedKey], map: "idx_api_keys_hashed")
  @@index([tenantId], map: "idx_api_keys_tenant")
  @@map("api_keys")
}
```

#### Subscription

Lemon Squeezy subscription state.

```prisma
model Subscription {
  id                 String    @id @default(uuid())
  tenantId           String    @unique @map("tenant_id")
  lsSubscriptionId   String    @unique @map("ls_subscription_id")
  lsCustomerId       String    @map("ls_customer_id")
  productId          String    @map("product_id")
  variantId          String    @map("variant_id")
  status             String    @default("active") // active | past_due | cancelled | trialing | paused
  currentPeriodEnd   DateTime? @map("current_period_end")
  createdAt          DateTime  @default(now()) @map("created_at")
  updatedAt          DateTime  @default(now()) @updatedAt @map("updated_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@map("subscriptions")
}
```

#### UsageRecord

Tracks operations per billing period for metered billing.

```prisma
model UsageRecord {
  id             String    @id @default(uuid())
  tenantId       String    @map("tenant_id")
  periodStart    DateTime  @map("period_start")
  periodEnd      DateTime  @map("period_end")
  operationCount Int       @default(0) @map("operation_count")
  reportedToLs   Boolean   @default(false) @map("reported_to_ls")
  reportedAt     DateTime? @map("reported_at")
  createdAt      DateTime  @default(now()) @map("created_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@unique([tenantId, periodStart])
  @@index([tenantId, periodEnd], map: "idx_usage_records_tenant_period")
  @@map("usage_records")
}
```

---

## Contracts Changes

The following changes are required in `packages/contracts/src/index.ts`:

### SessionDtoSchema Update

Replace existing `SessionDtoSchema` with:
```typescript
export const SessionDtoSchema = z.object({
  authenticated: z.boolean(),
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    roles: z.array(z.string()),
  }).nullable(),
  tenant: z.object({
    id: z.string(),
    name: z.string(),
    plan: z.string(),
  }).nullable(),
  subscription: z.object({
    status: z.string(),
    currentPeriodEnd: z.string().nullable(),
  }).nullable(),
  issuedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});
```

### ArtifactTypeSchema Update

Extend `ArtifactTypeSchema` to include new knowledge types:
```typescript
export const ArtifactTypeSchema = z.enum(["skill", "doc", "data", "template", "persona"]);
```

This affects MCP tools that use `ArtifactTypeSchema` — they will now accept `template` and `persona` as valid types, which is correct since agents should be able to read persona and template artifacts.

### New DTO Schemas

Add schemas for all Platform API endpoints:
- `DashboardOverviewDtoSchema` — replaces existing hardcoded DTO
- `KnowledgeItemDtoSchema` — replaces existing `KnowledgeItemDto`
- `KnowledgeTreeDtoSchema` — replaces existing `KnowledgeTreeDto`
- `SettingsProfileDtoSchema` — replaces existing `SettingsProfileDto`
- `SettingsSubscriptionDtoSchema`
- `SettingsWorkspaceDtoSchema`
- `ApiKeyDtoSchema`
- `BillingPlanDtoSchema`

All existing DTOs in `services/platform-api/src/modules/*/dto/` are **replaced entirely** — the existing shapes are incompatible with real data.

---

## Auth Flow

### OAuth Code Exchange (Google + GitHub)

1. **`POST /auth/oauth/:provider/start`** — receives `{ redirectUri }`, builds OAuth authorize URL with `client_id`, `redirect_uri`, `scope`, `state` (random CSRF token). Stores `state` in a short-lived httpOnly cookie (5 min TTL). Returns `{ url }`.

2. **Frontend** — does `window.location.href = url`. User authenticates with provider.

3. **`GET /auth/oauth/:provider/callback?code=...&state=...`** — validates `state` against cookie. Exchanges `code` for access token via provider's token endpoint. Fetches user profile (email, name, avatar) from provider API.

4. **Account resolution:**
   - Look up `OAuthAccount` by `(provider, providerAccountId)`
   - If found: load existing `User`
   - If not found: look up `User` by email
     - If user exists: create `OAuthAccount` linking new provider to existing user
     - If no user: create `User` + `OAuthAccount` + `Tenant` (id = uuid(), name = user's name + "'s workspace") + `UserTenantMembership(role: owner)`

5. **JWT creation:** Sign `{ sub: userId, tenant_id: tenantId, roles, scopes: [brain.read, brain.write], exp: 7d, iat, jti }` with `JWT_SECRET`.

6. **Redirect:** The callback sets the JWT as an httpOnly cookie directly on the response, then redirects to `${OAUTH_CALLBACK_BASE_URL}/dashboard`. No token in URL — avoids leaking JWT in browser history, referer headers, and server logs.

### OAuth Provider Specifics

**Google:**
- Authorize URL: `https://accounts.google.com/o/oauth2/v2/auth`
- Token URL: `https://oauth2.googleapis.com/token`
- User info URL: `https://www.googleapis.com/oauth2/v2/userinfo`
- Scopes: `openid email profile`

**GitHub:**
- Authorize URL: `https://github.com/login/oauth/authorize`
- Token URL: `https://github.com/login/oauth/access_token`
- User info URL: `https://api.github.com/user` + `https://api.github.com/user/emails`
- Scopes: `read:user user:email`

### Session Management

- JWT is stateless, stored in httpOnly cookie (set by OAuth callback and logout endpoints)
- `GET /auth/session` validates JWT and returns hydrated session (see SessionDtoSchema above)
- JWT expires in 7 days; user re-authenticates via OAuth
- `POST /auth/logout` clears the cookie

### API Key Auth (for agents)

Separate auth path for MCP/API access:
- Agent sends `x-api-key: ob_live_...` header
- Guard hashes the key with SHA-256, looks up in `ApiKey` table
- If found and not revoked: builds same `RequestContext` shape as JWT auth (tenantId, userId, roles, scopes)
- Updates `lastUsedAt` asynchronously (fire-and-forget, errors logged to stderr)

---

## Module Designs

### Dashboard Module

**`GET /dashboard/overview`** — authenticated, tenant-scoped

Returns:
```typescript
{
  continuityHealth: {
    resumeCallRate: number;      // % of sessions using brain.resume_state (from event_log)
    openCommitments: number;     // COUNT from commitments WHERE status = 'open'
    staleFacts: number;          // COUNT from facts WHERE validUntil < now() + 7d OR confidence < 0.5
  };
  exceptions: Array<{
    id: string;
    type: string;
    message: string;
    at: string;
  }>;                            // Recent error events + failed projection jobs (limit 10)
  recentActivity: Array<{
    id: string;
    eventType: string;
    actorId: string | null;
    summary: string;
    at: string;
  }>;                            // Last 20 events from event_log
  quickActions: Array<{
    label: string;
    count: number;
    href: string;
  }>;                            // Computed: stale facts, open handoffs, failed projections
}
```

**Query strategy for `resumeCallRate`:** Uses existing index `idx_event_log_tenant_event_type_created`. Query: count events where `eventType = 'tool_call.brain.resume_state'` vs total `tool_call.*` events in last 30 days.

**Note:** This DTO entirely replaces the existing `DashboardOverviewDto` which has incompatible field names (`continuityStatus`, `activeAgents`, `lastSuccessfulWrite`, `recentEvents`).

### Knowledge Module

**`GET /knowledge/tree`** — returns folder structure with counts

Dynamically built by querying:
- `facts` count: grouped by derived scope (storedBy = userId → Mine, projectId != null → Team, else → Org)
- `decisions` count: same derivation
- `tasks` count: same derivation
- `conventions` count: grouped by `scopeType`/`scopeId` (native columns)
- `artifacts` count: grouped by `(artifactType, scopeType, scopeId)` (native columns)

Scope mapping:
- "Mine" = facts/decisions/tasks where `storedBy = userId`; conventions/artifacts where `scopeType = 'individual'`
- "Team" = facts/decisions/tasks where `projectId IS NOT NULL` and project is accessible; conventions/artifacts where `scopeType = 'team'`
- "Org" = remainder for facts/decisions/tasks; conventions/artifacts where `scopeType = 'org'`

**`GET /knowledge/items?type=...&scope=...&q=...&page=...&limit=...`** — polymorphic query

The `type` param routes to the correct table:

| type | Table | artifactType |
|------|-------|-------------|
| fact | facts | — |
| decision | decisions | — |
| task | tasks | — |
| convention | conventions | — |
| skill | artifacts | skill |
| doc | artifacts | doc |
| data | artifacts | data |
| template | artifacts | template |
| persona | artifacts | persona |

All queries apply: tenant filter, scope filter (derived for facts/decisions/tasks, native for conventions/artifacts), text search (ILIKE on key fields), pagination.

**Pagination response format:**
```typescript
{
  items: KnowledgeItem[];
  total: number;
  page: number;
  limit: number;
}
```

Returns normalized `KnowledgeItem`:
```typescript
{
  id: string;
  type: string;           // fact | decision | task | convention | skill | doc | ...
  title: string;          // fact.key, decision.title, artifact.name, convention.key
  summary: string;        // truncated content preview
  scope: { type: string; id: string };
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;  // type-specific fields
}
```

**Note:** This DTO entirely replaces the existing `KnowledgeItemDto` which has incompatible fields (`source`, `folderKind`, `preview`, `access`, `status`, `lastUsedBy`, `timeAgo`, `version`).

**`GET /knowledge/items/:id?type=...`** — reads full item from appropriate table

**`POST /knowledge/items`** — creates item. Body includes `type` discriminator. For artifacts: accepts file upload (multipart), stores in S3 via `@one-brain/storage` package, creates DB record.

**`PATCH /knowledge/items/:id`** — updates. For artifacts: can update name, description, content (re-upload to S3).

**`POST /knowledge/items/:id/archive`** — facts: sets `validUntil = now()`. Artifacts: sets `visibility = 'archived'`. Conventions: soft-delete via a `status = 'archived'` convention value prefix (not destructive delete). Tasks/decisions: sets `status = 'archived'`.

**`POST /knowledge/items/:id/restore`** — reverses archive.

**`POST /knowledge/items/:id/duplicate`** — copies record with new ID. For artifacts: copies S3 object via `@one-brain/storage`.

**`POST /knowledge/items/:id/move`** — changes scope. For conventions/artifacts: updates `scopeType`/`scopeId`. For facts/decisions/tasks: updates `storedBy` (Mine↔Org) or `projectId` (Team). Enforces: only owner/admin can promote to org scope.

### Settings Module

- **`GET /settings/profile`** — reads `User` + `OAuthAccount` providers. Returns `{ id, email, name, avatarUrl, linkedProviders: ['google', 'github'] }`. Replaces existing `SettingsProfileDto` (which has `displayName`, `timezone` — both dropped; timezone was never persisted).
- **`PATCH /settings/profile`** — updates `User.name` only. Email is immutable (from OAuth).
- **`GET /settings/subscription`** — reads `Subscription` + current `UsageRecord`. Returns `{ plan, status, usage: { current, limit }, currentPeriodEnd, nextBillingDate }`.
- **`GET /settings/workspace`** — reads `Tenant` + `UserTenantMembership` count. Returns `{ id, name, memberCount, plan, createdAt }`. Workspace name is read-only in V1.
- **`POST /settings/export`** — runs as an in-process async task (no job queue in V1). Uses `setImmediate` / `process.nextTick` to run after response. Queries all user data scoped to tenant, packages as JSON, stores in S3 via `@one-brain/storage`, returns `{ jobId, status: 'accepted' }`. Status polling not in V1 — user receives download link at their email (future).
- **`DELETE /settings/account`** — soft-delete: sets `User.status = 'inactive'`, revokes all API keys (`revokedAt = now()`), cancels Lemon Squeezy subscription. Data retained 30 days.

### Connect Module

- **`GET /connect/mcp-config`** — returns MCP JSON config with redacted key (`ob_live_••••`). If user has no keys, returns config with placeholder.
- **`GET /connect/keys`** — lists API keys: `{ id, name, keyPrefix, lastUsedAt, createdAt, revokedAt }`. Never returns full key.
- **`POST /connect/keys`** — generates new key: `ob_live_` + 32 random hex bytes. Stores SHA-256 hash. Returns `{ id, name, key }` — `key` is the plaintext, shown once.
- **`DELETE /connect/keys/:id`** — sets `revokedAt = now()`.

### Billing Module

**New module** — `BillingModule`, `BillingService`, `BillingController` created from scratch (no existing scaffold).

- **`GET /billing/plan`** — reads `Subscription` + current `UsageRecord`. Returns plan details, usage, next billing date.
- **`POST /billing/checkout-session`** — receives `{ variantId }`. Calls Lemon Squeezy API `POST /v1/checkouts` to create checkout URL. Returns `{ url }`. Frontend redirects user.
- **`POST /billing/portal-session`** — calls Lemon Squeezy customer portal API. Returns `{ url }`.
- **`POST /billing/webhooks/lemonsqueezy`** — receives webhook events. **This endpoint is excluded from JwtAuthGuard and TenantGuard** (Lemon Squeezy servers call it, not authenticated users). Verifies signature using `LEMONSQUEEZY_WEBHOOK_SECRET`. Handles:
  - `subscription_created` — upserts `Subscription`
  - `subscription_updated` — updates status, period end
  - `subscription_cancelled` — sets status to cancelled
  - `subscription_payment_success` — updates period, resets usage tracking

---

## Error Handling

### Global Exception Filter

Add a NestJS global exception filter that standardizes all error responses:

```typescript
{
  error: string;      // machine-readable code: "UNAUTHORIZED", "NOT_FOUND", "VALIDATION_ERROR", etc.
  message: string;    // human-readable description
  statusCode: number; // HTTP status
}
```

Maps:
- Zod/class-validator errors → 422 `VALIDATION_ERROR`
- `UnauthorizedException` → 401 `UNAUTHORIZED`
- `ForbiddenException` → 403 `FORBIDDEN`
- `NotFoundException` → 404 `NOT_FOUND`
- `NotImplementedException` → removed entirely (no stubs remain)
- Unhandled errors → 500 `INTERNAL_ERROR` (message redacted in production)

---

## Security

- **CORS** — configured in `main.ts` via `ALLOWED_ORIGINS` env var (already exists). Credentials enabled for cookie-based auth.
- **OAuth state validation** — CSRF protection via httpOnly cookie with random state
- **Token encryption** — OAuth access/refresh tokens encrypted with AES-256-GCM using `ENCRYPTION_KEY`
- **API key hashing** — keys stored as SHA-256, never in plaintext after creation
- **Tenant isolation** — every query includes `tenantId` from authenticated context
- **Scope enforcement** — Knowledge move-to-org requires owner/admin role
- **Webhook bypass** — billing webhook endpoint excluded from auth guards, uses signature verification instead
- **Rate limiting** — implemented via `@nestjs/throttler` (in-memory for V1, Redis-backed when scaling). Auth endpoints: 10 req/min. Key creation: 5 req/min. General API: 100 req/min.

---

## Environment Variables

New variables (add to `.env.example`):

```bash
# OAuth providers
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
OAUTH_CALLBACK_BASE_URL=http://localhost:3000

# Token encryption
ENCRYPTION_KEY= # 32-byte hex string for AES-256-GCM

# Lemon Squeezy billing
LEMONSQUEEZY_API_KEY=
LEMONSQUEEZY_WEBHOOK_SECRET=
LEMONSQUEEZY_STORE_ID=
```

Existing variables already documented: `JWT_SECRET`, `DATABASE_URL`, `ALLOWED_ORIGINS`, `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_ENDPOINT`.

---

## Migration Strategy

### New Tables

Migration `012_platform_api_models.up.sql` creates: `users`, `oauth_accounts`, `user_tenant_memberships`, `api_keys`, `subscriptions`, `usage_records` with all indexes and constraints.

### Existing Data

Existing tenants in the database are MCP-only (created by `ensureTenant` in the ingest service). They have no corresponding `User` records. This is expected — existing tenants continue to work via MCP (JWT/API key auth). Users are only created when someone signs up via OAuth in the web app. No backfill needed.

---

## Implementation Order

1. Data model (Prisma schema + migration)
2. Contracts (update SessionDtoSchema, ArtifactTypeSchema, add new DTOs)
3. Auth (OAuth flow + JWT cookie + API key guard)
4. Settings (profile, subscription, workspace)
5. Dashboard (read-only aggregations)
6. Knowledge (polymorphic CRUD)
7. Connect (API key management)
8. Billing (Lemon Squeezy integration)

---

## What Changes vs Current Code

- All stub/hardcoded service methods replaced with real DB queries
- All `NotImplementedException` throws removed
- All existing DTOs in platform-api modules replaced with new shapes
- `SessionDtoSchema` in contracts updated (breaking change for any consumer)
- `ArtifactTypeSchema` in contracts extended with `template` and `persona`
- NestJS module structure preserved
- Existing guards/decorators preserved and extended
- New migration file for 6 new models
- New `BillingModule` created from scratch
- Global exception filter added
- Existing tests continue to pass (`pnpm validate` remains the gate)

## What Does NOT Change

- MCP server, ingest-service, memory-core, context-compiler, policy-engine — untouched
- Existing packages (db, contracts, auth-middleware, embeddings, storage) — only `db` gets new models, `contracts` gets schema updates
- Existing Prisma models (no column additions to facts/decisions/tasks)
- All existing MCP tools and their behavior
- Living plan (`PLATFORM_API_LIVING_PLAN.md`) should be updated separately to reflect this spec
