# ADR: platform-api Completion Plan

**Date:** 2026-04-02  
**Owner:** Paul / One Brain  
**Status:** Accepted — implementation pending  
**Branch:** `feat/capture-proxy`

---

## Context

The `platform-api` has a working auth layer (OAuth + email/password, email verification, rate limiting, JWT/cookie). Six gaps remain before the API can be considered production-ready. This ADR documents every gap, the full implementation design, files touched, DB changes, and acceptance criteria.

---

## Gap 1 — Tenant invite flow (P0)

### Problem
`UserTenantMembership` exists in the DB but there are no endpoints to invite, list, or remove members. OneBrain is effectively single-user today.

### Decision
Email-based invite flow. Inviter sends a link; invitee clicks → creates account (or logs in) → auto-joins the tenant.

### DB changes

**Migration:** `016_tenant_invites.up.sql`

```sql
CREATE TABLE tenant_invites (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invited_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member',
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,        -- 7 days
  accepted_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_tenant_invites_tenant ON tenant_invites(tenant_id);
CREATE INDEX idx_tenant_invites_email  ON tenant_invites(email);
```

**Prisma model:**
```prisma
model TenantInvite {
  id         String    @id @default(uuid())
  tenantId   String    @map("tenant_id")
  invitedBy  String    @map("invited_by")
  email      String
  role       String    @default("member")
  tokenHash  String    @unique @map("token_hash")
  expiresAt  DateTime  @map("expires_at")
  acceptedAt DateTime? @map("accepted_at")
  createdAt  DateTime  @default(now()) @map("created_at")

  tenant  Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  inviter User   @relation("SentInvites", fields: [invitedBy], references: [id], onDelete: Cascade)

  @@map("tenant_invites")
}
```

Add to `User`: `sentInvites TenantInvite[] @relation("SentInvites")`  
Add to `Tenant`: `invites TenantInvite[]`

### Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/tenants/:tenantId/members/invite` | JWT (owner/admin only) | Send invite email |
| `GET` | `/tenants/:tenantId/members` | JWT (any member) | List members + pending invites |
| `DELETE` | `/tenants/:tenantId/members/:userId` | JWT (owner only) | Remove member |
| `POST` | `/auth/invite/accept` | None | Accept invite → join or register |

### Request / Response shapes

**POST /tenants/:tenantId/members/invite**
```ts
// Request
{ email: string; role?: "member" | "admin" }

// Response 200
{ ok: true; inviteId: string }

// Errors
// 403 — caller not owner/admin
// 409 — user already a member
// 422 — invalid role
```

**GET /tenants/:tenantId/members**
```ts
// Response 200
{
  members: Array<{
    userId: string;
    email: string;
    name: string | null;
    role: string;
    joinedAt: string;
  }>;
  pendingInvites: Array<{
    id: string;
    email: string;
    role: string;
    expiresAt: string;
    invitedBy: string;
  }>;
}
```

**DELETE /tenants/:tenantId/members/:userId**
```ts
// Response 200
{ ok: true }
// Errors
// 403 — not owner
// 400 — cannot remove last owner
```

**POST /auth/invite/accept**
```ts
// Request
{ token: string; password?: string; name?: string }
// If user already exists → auto-join (password ignored)
// If new user → requires password (min 8 + non-alpha)

// Response 200
{ ok: true }
// + Set-Cookie: session=<JWT>

// Errors
// 400 — token invalid or expired
// 409 — already a member
```

### Email template
New: `invite.ts` — "You've been invited to {workspace} on OneBrain"  
Link format: `{EMAIL_BASE_URL}/accept-invite?token={rawToken}`

### Service: `TenantsService`
New module: `services/platform-api/src/modules/tenants/`
- `tenants.module.ts`
- `tenants.controller.ts`
- `tenants.service.ts`

`AuthService` handles `acceptInvite()` (token validation + account creation/join logic).

### Acceptance criteria
1. Owner can invite by email → receives Ethereal preview in dev
2. Accepting with valid token → user is member of tenant, JWT issued
3. Accepting with expired token → 400
4. Duplicate member invite → 409
5. Non-owner invite attempt → 403
6. Last owner cannot be removed
7. Tests: `tenants.e2e.test.ts` — 8+ cases

---

## Gap 2 — Token refresh (P1)

### Problem
JWTs are 7-day hard expiry. No renewal path. After 7 days the user is hard-logged out.

### Decision
Sliding refresh via a `POST /auth/refresh` endpoint. Issue a short-lived access token (15min) + long-lived refresh token (30 days). Refresh token stored in DB (hashed), rotated on each use.

### DB changes

**Migration:** `017_refresh_tokens.up.sql`

```sql
CREATE TABLE refresh_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  rotated_at  TIMESTAMPTZ,               -- set when replaced; old token invalid
  revoked_at  TIMESTAMPTZ,               -- explicit revoke (logout)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_refresh_tokens_user ON refresh_tokens(user_id);
```

**Prisma model:**
```prisma
model RefreshToken {
  id         String    @id @default(uuid())
  userId     String    @map("user_id")
  tenantId   String    @map("tenant_id")
  tokenHash  String    @unique @map("token_hash")
  expiresAt  DateTime  @map("expires_at")
  rotatedAt  DateTime? @map("rotated_at")
  revokedAt  DateTime? @map("revoked_at")
  createdAt  DateTime  @default(now()) @map("created_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@map("refresh_tokens")
}
```

### Token lifetimes

| Token | Lifetime | Storage |
|-------|----------|---------|
| Access JWT | 15 minutes | `session` httpOnly cookie |
| Refresh token | 30 days | `refresh_token` httpOnly cookie (separate) |

### Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/auth/refresh` | Refresh token cookie | Issue new access token |
| `POST` | `/auth/logout` | Any | Revoke refresh token + clear cookies |

### Endpoint details

**POST /auth/refresh**
```ts
// Reads refresh_token cookie
// Response 200 — new access JWT in session cookie
{ ok: true }

// Errors
// 401 — missing, invalid, expired, or already-rotated refresh token
```

Rotation: on each `/auth/refresh`:
1. Verify `refresh_token` cookie → look up DB by hash
2. Check not expired, not rotated, not revoked
3. Mark old record `rotatedAt = now()`
4. Issue new refresh token → new DB row
5. Issue new access JWT
6. Set both cookies

**POST /auth/logout**
```ts
// Marks refresh token as revoked
// Clears both session + refresh_token cookies
{ ok: true }
```

### Auth flow change
All login/verifyEmail/acceptInvite endpoints that currently issue a 7-day JWT must switch to:
- Access JWT (15min) → `session` cookie
- Refresh token (30d, raw) → `refresh_token` cookie, hash stored in DB

### Acceptance criteria
1. Fresh login → two cookies set (`session` 15min + `refresh_token` 30d)
2. After access token expires → `/auth/refresh` issues new access token
3. Refresh token rotates on each use (old token rejected after rotation)
4. Logout revokes refresh token — subsequent `/auth/refresh` returns 401
5. Tests: 6+ cases in `auth.email.e2e.test.ts`

---

## Gap 3 — Resend verification throttle (P2)

### Problem
`POST /auth/email/verify/resend` is unauthenticated and unthrottled. Can be used to spam email addresses.

### Decision
Same in-memory rate limiter pattern as login. 3 resend attempts per email per hour → 429.

### Implementation

In `AuthService.resendVerification`:

```ts
// Module-level
const _resendAttempts = new Map<string, { count: number; windowStart: number }>();
const RESEND_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const RESEND_MAX = 3;
export const _resetResendAttempts = () => _resendAttempts.clear(); // test only

// In resendVerification(email):
const now = Date.now();
const bucket = _resendAttempts.get(email);
if (bucket && now - bucket.windowStart < RESEND_WINDOW_MS && bucket.count >= RESEND_MAX) {
  // Still return 200 — no enumeration. Just don't send.
  return;
}
// Update bucket
// ... rest of logic
```

Note: return `200` even when throttled (not 429) — 429 would leak that the email is known/active.

### Files changed
- `services/platform-api/src/modules/auth/auth.service.ts`

### Acceptance criteria
1. First 3 resend calls → emails sent (Ethereal previews logged)
2. 4th call within 1 hour → silently no-ops, still returns `{ ok: true }`
3. After window resets → resend works again
4. Tests: 2 new cases in `auth.email.e2e.test.ts`

---

## Gap 4 — Account deletion audit (P3)

### Problem
`DELETE /account` exists. Need to verify full cascade correctness before users start deleting real data.

### Expected cascade on user delete
All cascades should be handled by DB foreign key `ON DELETE CASCADE`:

| Table | FK | Expected |
|-------|----|----------|
| `oauth_accounts` | `user_id → users.id` | ✅ CASCADE |
| `user_tenant_memberships` | `user_id → users.id` | Verify |
| `api_keys` | `user_id → users.id` | Verify |
| `user_passwords` | `user_id → users.id` | ✅ CASCADE |
| `password_reset_tokens` | `user_id → users.id` | ✅ CASCADE |
| `email_verification_tokens` | `user_id → users.id` | ✅ CASCADE |
| `refresh_tokens` | `user_id → users.id` | ✅ CASCADE (after Gap 2) |
| `tenant_invites` | `invited_by → users.id` | ✅ CASCADE (after Gap 1) |

**Edge case:** If user is the last owner of a tenant — the tenant becomes ownerless. Two options:
- **Option A (chosen):** Block deletion if user is sole tenant owner. Return `409 "Transfer or delete your workspace before deleting your account"`.
- Option B: Auto-delete the tenant. Destructive, dangerous.

### Implementation
In `SettingsService.deleteAccount(userId)`:
1. Check if user is sole owner of any tenant
2. If yes → throw `ConflictException`
3. If no → `prisma.user.delete({ where: { id: userId } })` — cascade handles the rest

### Files changed
- `services/platform-api/src/modules/settings/settings.service.ts`

### Acceptance criteria
1. Sole tenant owner → 409 with clear message
2. Non-sole-owner (has co-owner) → deletion succeeds, all linked records gone
3. Verify via DB query: no orphan rows in any child table
4. Tests: `settings.e2e.test.ts` — 3 cases

---

## Gap 5 — Test coverage: billing, connect, settings, dashboard (P4)

### Problem
Zero test coverage on 4 modules. No confidence in regressions.

### Scope

**Connect module** (`connect.e2e.test.ts`):
- `GET /connect/keys` → returns list
- `POST /connect/keys` → creates key, returns `{ key, id }`
- `DELETE /connect/keys/:id` → removes key
- `GET /connect/mcp-config` → returns valid MCP JSON shape

**Settings module** (`settings.e2e.test.ts`):
- `GET /settings/profile` → returns user fields
- `PATCH /settings/profile` → updates name
- `GET /settings/workspace` → returns tenant
- `DELETE /settings/account` (sole owner) → 409
- `DELETE /settings/account` (non-sole-owner) → 200, user gone

**Dashboard module** (`dashboard.e2e.test.ts`):
- `GET /dashboard/overview` → returns expected shape

**Billing module** — unit tests only (no real LemonSqueezy calls):
- Mock `BillingService` deps
- `GET /billing/subscription` → returns plan shape
- `POST /billing/checkout-session` → calls LemonSqueezy, returns URL
- Webhook handler → updates `Subscription` row correctly

### Pattern
All e2e tests follow the same pattern as `auth.email.e2e.test.ts`:
- `makeUser()` / `makeEmail()` helpers
- Direct service method calls (no HTTP layer)
- DB cleanup in `afterAll`

---

## Gap 6 — CSRF hardening (P5)

### Problem
`SameSite=lax` protects against most CSRF. But `lax` still allows cross-site GET requests and top-level navigation POSTs. If the frontend ever adds third-party embeds or the API is called from non-browser clients with cookie jars, there's exposure.

### Decision
Add `csrf-csrf` package (double-submit cookie pattern). Only applied to state-changing endpoints (`POST`, `PATCH`, `PUT`, `DELETE`). `GET` and `OPTIONS` exempt.

### Implementation

```bash
pnpm --filter @one-brain/platform-api add csrf-csrf
```

In `main.ts`:
```ts
import { doubleCsrf } from 'csrf-csrf';

const { generateToken, doubleCsrfProtection } = doubleCsrf({
  getSecret: () => process.env.CSRF_SECRET!,
  cookieName: '__Host-csrf',
  cookieOptions: { sameSite: 'strict', secure: true, path: '/' },
  size: 64,
  getTokenFromRequest: (req) => req.headers['x-csrf-token'] as string,
});

app.use(doubleCsrfProtection);
```

New endpoint: `GET /auth/csrf-token` — returns a CSRF token for the current session.

### Exempt paths
- All `GET`/`HEAD`/`OPTIONS`
- OAuth callback (`/auth/oauth/:provider/callback`) — redirected from provider
- LemonSqueezy webhook (`/billing/webhooks/lemonsqueezy`) — HMAC-verified separately

### Client requirement
Frontend must:
1. Call `GET /auth/csrf-token` on app load
2. Store token in memory (not localStorage)
3. Send as `X-CSRF-Token` header on every state-changing request

### Acceptance criteria
1. POST without CSRF token → 403
2. POST with valid CSRF token → 200
3. OAuth callback and LemonSqueezy webhook still work (exempt)
4. Tests: 2 cases in a CSRF-specific test file

---

## Implementation order

```
Gap 2 (token refresh) → touches auth flow, do before Gap 1
Gap 1 (invite flow)   → new module, clean to add after refresh is stable
Gap 3 (resend throttle) → 30-min job, do anytime
Gap 4 (account delete audit) → small fix, any time
Gap 5 (test coverage) → parallel with other work
Gap 6 (CSRF) → last, after everything else is stable
```

## Files created/modified (full list)

| File | Change |
|------|--------|
| `infra/migrations/016_tenant_invites.up.sql` | New |
| `infra/migrations/017_refresh_tokens.up.sql` | New |
| `packages/db/prisma/schema.prisma` | Add `TenantInvite`, `RefreshToken` models |
| `services/platform-api/src/modules/tenants/tenants.module.ts` | New |
| `services/platform-api/src/modules/tenants/tenants.controller.ts` | New |
| `services/platform-api/src/modules/tenants/tenants.service.ts` | New |
| `services/platform-api/src/modules/auth/auth.service.ts` | Add `acceptInvite`, `refresh`, update login/verify to issue refresh tokens, resend throttle |
| `services/platform-api/src/modules/auth/auth.controller.ts` | Add `/auth/invite/accept`, `/auth/refresh` |
| `services/platform-api/src/modules/auth/email/templates/invite.ts` | New |
| `services/platform-api/src/modules/settings/settings.service.ts` | Sole-owner guard on delete |
| `services/platform-api/src/modules/auth/auth.email.e2e.test.ts` | Refresh + resend throttle cases |
| `services/platform-api/src/modules/tenants/tenants.e2e.test.ts` | New — 8+ cases |
| `services/platform-api/src/modules/settings/settings.e2e.test.ts` | New — 5 cases |
| `services/platform-api/src/modules/connect/connect.e2e.test.ts` | New — 4 cases |
| `services/platform-api/src/modules/dashboard/dashboard.e2e.test.ts` | New — 1 case |
| `services/platform-api/src/modules/billing/billing.service.test.ts` | Expand — webhook handler |
| `services/platform-api/src/main.ts` | CSRF middleware (Gap 6) |

## Done criteria for "platform-api fully done"
- [ ] All 6 gaps implemented
- [ ] `tsc --noEmit` clean
- [ ] All tests green
- [ ] No direct DB mutations in tests
- [ ] Every module has at least one test file
