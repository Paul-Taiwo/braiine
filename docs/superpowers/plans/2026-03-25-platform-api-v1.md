# Platform API V1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace all stub/hardcoded Platform API endpoints with real database-backed implementations — auth, dashboard, knowledge, settings, connect, and billing.

**Architecture:** NestJS service at `services/platform-api` consuming `@one-brain/db` (Prisma) and `@one-brain/contracts` (Zod schemas). OAuth code exchange for Google+GitHub, JWT sessions in httpOnly cookies, API key auth for agents, Lemon Squeezy billing webhooks.

**Tech Stack:** NestJS 11, Prisma, Zod, JWT (jsonwebtoken), node:crypto (AES-256-GCM, SHA-256), Lemon Squeezy API, Vitest

**Spec:** `docs/superpowers/specs/2026-03-25-platform-api-v1-design.md`

---

## File Map

### New Files

| File | Responsibility |
|------|---------------|
| `infra/migrations/012_platform_api_models.up.sql` | Create 6 new tables |
| `infra/migrations/012_platform_api_models.down.sql` | Drop 6 new tables |
| `services/platform-api/src/infra/crypto.ts` | AES-256-GCM encrypt/decrypt for OAuth tokens |
| `services/platform-api/src/infra/oauth/google.ts` | Google OAuth URL builder + token exchange + profile fetch |
| `services/platform-api/src/infra/oauth/github.ts` | GitHub OAuth URL builder + token exchange + profile fetch |
| `services/platform-api/src/infra/oauth/types.ts` | Shared OAuth types (OAuthProfile, OAuthTokens) |
| `services/platform-api/src/infra/filters/global-exception.filter.ts` | Standardized error response envelope |
| `services/platform-api/src/modules/auth/guards/api-key.guard.ts` | x-api-key header auth for agents |
| `services/platform-api/src/modules/billing/billing.module.ts` | Billing module |
| `services/platform-api/src/modules/billing/billing.controller.ts` | Billing endpoints |
| `services/platform-api/src/modules/billing/billing.service.ts` | Lemon Squeezy API integration |
| `services/platform-api/src/modules/auth/auth.service.test.ts` | Auth service tests |
| `services/platform-api/src/modules/dashboard/dashboard.service.test.ts` | Dashboard service tests |
| `services/platform-api/src/modules/knowledge/knowledge.service.test.ts` | Knowledge service tests |
| `services/platform-api/src/modules/settings/settings.service.test.ts` | Settings service tests |
| `services/platform-api/src/modules/connect/connect.service.test.ts` | Connect service tests |
| `services/platform-api/src/modules/billing/billing.service.test.ts` | Billing service tests |

### Modified Files

| File | Changes |
|------|---------|
| `packages/db/prisma/schema.prisma` | Add 6 new models + Tenant relations |
| `packages/contracts/src/index.ts` | Update SessionDtoSchema, ArtifactTypeSchema; add new DTO schemas |
| `packages/contracts/src/index.test.ts` | Add tests for new schemas |
| `services/platform-api/package.json` | Add `@nestjs/throttler` dependency |
| `services/platform-api/src/app.module.ts` | Add BillingModule, ThrottlerModule |
| `services/platform-api/src/main.ts` | Add global exception filter, cookie parser |
| `services/platform-api/src/modules/auth/auth.module.ts` | Export ApiKeyGuard |
| `services/platform-api/src/modules/auth/auth.controller.ts` | Rewrite OAuth + session + logout with real logic |
| `services/platform-api/src/modules/auth/auth.service.ts` | Rewrite with real OAuth + DB queries |
| `services/platform-api/src/modules/auth/guards/jwt-auth.guard.ts` | Add cookie-based JWT extraction |
| `services/platform-api/src/modules/auth/types/auth-request-context.ts` | Add email field to SessionUserContext |
| `services/platform-api/src/modules/dashboard/dashboard.service.ts` | Replace hardcoded data with real DB queries |
| `services/platform-api/src/modules/dashboard/dto/dashboard-overview.dto.ts` | Replace with new DTO shape |
| `services/platform-api/src/modules/knowledge/knowledge.controller.ts` | Rewrite all endpoints |
| `services/platform-api/src/modules/knowledge/knowledge.service.ts` | Replace hardcoded data with polymorphic DB queries |
| `services/platform-api/src/modules/knowledge/dto/knowledge.dto.ts` | Replace with new DTO shape |
| `services/platform-api/src/modules/settings/settings.controller.ts` | Rewrite all endpoints |
| `services/platform-api/src/modules/settings/settings.service.ts` | Replace hardcoded data with real DB queries |
| `services/platform-api/src/modules/settings/dto/settings-profile.dto.ts` | Replace with new shape |
| `services/platform-api/src/modules/connect/connect.controller.ts` | Add key CRUD endpoints |
| `services/platform-api/src/modules/connect/connect.service.ts` | Replace with real API key management |
| `services/platform-api/src/modules/connect/dto/mcp-config.dto.ts` | Add ApiKeyDto |
| `.env.example` | Add OAuth, encryption, Lemon Squeezy vars |

---

## Phase 1: Data Model + Contracts

### Task 1: Prisma Schema — Add 6 New Models

**Files:**
- Modify: `packages/db/prisma/schema.prisma`

- [ ] **Step 1: Add User model to schema.prisma**

After the existing `Tenant` model, add:

```prisma
model User {
  id        String   @id @default(uuid())
  email     String   @unique
  name      String?
  avatarUrl String?  @map("avatar_url")
  status    String   @default("active")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @default(now()) @updatedAt @map("updated_at")

  oauthAccounts     OAuthAccount[]
  tenantMemberships UserTenantMembership[]
  apiKeys           ApiKey[]

  @@map("users")
}
```

- [ ] **Step 2: Add OAuthAccount model**

```prisma
model OAuthAccount {
  id                String   @id @default(uuid())
  userId            String   @map("user_id")
  provider          String
  providerAccountId String   @map("provider_account_id")
  accessTokenEnc    String?  @map("access_token_enc")
  refreshTokenEnc   String?  @map("refresh_token_enc")
  createdAt         DateTime @default(now()) @map("created_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([provider, providerAccountId])
  @@index([userId], map: "idx_oauth_accounts_user")
  @@map("oauth_accounts")
}
```

- [ ] **Step 3: Add UserTenantMembership model**

```prisma
model UserTenantMembership {
  id        String   @id @default(uuid())
  userId    String   @map("user_id")
  tenantId  String   @map("tenant_id")
  role      String   @default("owner")
  createdAt DateTime @default(now()) @map("created_at")

  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@unique([userId, tenantId])
  @@index([tenantId], map: "idx_user_tenant_memberships_tenant")
  @@map("user_tenant_memberships")
}
```

- [ ] **Step 4: Add ApiKey model**

```prisma
model ApiKey {
  id         String    @id @default(uuid())
  tenantId   String    @map("tenant_id")
  userId     String    @map("user_id")
  name       String
  keyPrefix  String    @map("key_prefix")
  hashedKey  String    @map("hashed_key")
  lastUsedAt DateTime? @map("last_used_at")
  revokedAt  DateTime? @map("revoked_at")
  createdAt  DateTime  @default(now()) @map("created_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([hashedKey], map: "idx_api_keys_hashed")
  @@index([tenantId], map: "idx_api_keys_tenant")
  @@map("api_keys")
}
```

- [ ] **Step 5: Add Subscription model**

```prisma
model Subscription {
  id               String    @id @default(uuid())
  tenantId         String    @unique @map("tenant_id")
  lsSubscriptionId String    @unique @map("ls_subscription_id")
  lsCustomerId     String    @map("ls_customer_id")
  productId        String    @map("product_id")
  variantId        String    @map("variant_id")
  status           String    @default("active")
  currentPeriodEnd DateTime? @map("current_period_end")
  createdAt        DateTime  @default(now()) @map("created_at")
  updatedAt        DateTime  @default(now()) @updatedAt @map("updated_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@map("subscriptions")
}
```

- [ ] **Step 6: Add UsageRecord model**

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

- [ ] **Step 7: Add relations to existing Tenant model**

Add these lines inside the existing `Tenant` model block:

```prisma
  memberships    UserTenantMembership[]
  apiKeys        ApiKey[]
  subscription   Subscription?
  usageRecords   UsageRecord[]
```

- [ ] **Step 8: Run `pnpm db:generate` and verify**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" pnpm db:generate`
Expected: Prisma client generates without errors.

- [ ] **Step 9: Commit**

```bash
git add packages/db/prisma/schema.prisma
git commit -m "feat(db): add User, OAuthAccount, UserTenantMembership, ApiKey, Subscription, UsageRecord models"
```

### Task 2: SQL Migration

**Files:**
- Create: `infra/migrations/012_platform_api_models.up.sql`
- Create: `infra/migrations/012_platform_api_models.down.sql`

- [ ] **Step 1: Write the up migration**

Create `infra/migrations/012_platform_api_models.up.sql`:

```sql
CREATE TABLE users (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  name       TEXT,
  avatar_url TEXT,
  status     TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE oauth_accounts (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  access_token_enc    TEXT,
  refresh_token_enc   TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_account_id)
);
CREATE INDEX idx_oauth_accounts_user ON oauth_accounts(user_id);

CREATE TABLE user_tenant_memberships (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'owner',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, tenant_id)
);
CREATE INDEX idx_user_tenant_memberships_tenant ON user_tenant_memberships(tenant_id);

CREATE TABLE api_keys (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  hashed_key   TEXT NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_api_keys_hashed ON api_keys(hashed_key);
CREATE INDEX idx_api_keys_tenant ON api_keys(tenant_id);

CREATE TABLE subscriptions (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  ls_subscription_id TEXT NOT NULL UNIQUE,
  ls_customer_id     TEXT NOT NULL,
  product_id         TEXT NOT NULL,
  variant_id         TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active',
  current_period_end TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE usage_records (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  operation_count INTEGER NOT NULL DEFAULT 0,
  reported_to_ls  BOOLEAN NOT NULL DEFAULT false,
  reported_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, period_start)
);
CREATE INDEX idx_usage_records_tenant_period ON usage_records(tenant_id, period_end);
```

- [ ] **Step 2: Write the down migration**

Create `infra/migrations/012_platform_api_models.down.sql`:

```sql
DROP TABLE IF EXISTS usage_records;
DROP TABLE IF EXISTS subscriptions;
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS user_tenant_memberships;
DROP TABLE IF EXISTS oauth_accounts;
DROP TABLE IF EXISTS users;
```

- [ ] **Step 3: Run migration and verify**

Run: `make migrate-up`
Expected: `012_platform_api_models` applied successfully.

- [ ] **Step 4: Run migration check**

Run: `pnpm migration:check`
Expected: Full cycle (up → down → up) passes.

- [ ] **Step 5: Commit**

```bash
git add infra/migrations/012_platform_api_models.up.sql infra/migrations/012_platform_api_models.down.sql
git commit -m "feat(migrations): add platform API models (users, oauth, api_keys, subscriptions, usage)"
```

### Task 3: Update Contracts

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/index.test.ts`

- [ ] **Step 1: Write tests for new/updated schemas**

Add to `packages/contracts/src/index.test.ts`:

```typescript
it("SessionDtoSchema accepts new shape with subscription", () => {
  const result = SessionDtoSchema.parse({
    authenticated: true,
    user: { id: "u1", email: "a@b.com", name: "A", avatarUrl: null, roles: ["owner"] },
    tenant: { id: "t1", name: "Workspace", plan: "free" },
    subscription: { status: "active", currentPeriodEnd: null },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date().toISOString(),
  });
  expect(result.user?.email).toBe("a@b.com");
  expect(result.subscription?.status).toBe("active");
});

it("ArtifactTypeSchema accepts template and persona", () => {
  expect(ArtifactTypeSchema.parse("template")).toBe("template");
  expect(ArtifactTypeSchema.parse("persona")).toBe("persona");
});

it("KnowledgeItemDtoSchema validates normalized item", () => {
  const result = KnowledgeItemDtoSchema.parse({
    id: "f1", type: "fact", title: "api.base_url", summary: "https://...",
    scope: { type: "individual", id: "u1" },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    metadata: {},
  });
  expect(result.type).toBe("fact");
});

it("ApiKeyDtoSchema validates key response", () => {
  const result = ApiKeyDtoSchema.parse({
    id: "k1", name: "My Key", keyPrefix: "ob_live_abcd",
    lastUsedAt: null, revokedAt: null, createdAt: new Date().toISOString(),
  });
  expect(result.keyPrefix).toBe("ob_live_abcd");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/contracts test`
Expected: FAIL — schemas don't exist yet.

- [ ] **Step 3: Update SessionDtoSchema in contracts**

In `packages/contracts/src/index.ts`, replace the existing `SessionDtoSchema` with:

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
export type SessionDto = z.infer<typeof SessionDtoSchema>;
```

- [ ] **Step 4: Extend ArtifactTypeSchema**

Find the existing `ArtifactTypeSchema` and replace:

```typescript
export const ArtifactTypeSchema = z.enum(["skill", "doc", "data", "template", "persona"]);
```

- [ ] **Step 5: Add new DTO schemas**

Add to `packages/contracts/src/index.ts`:

```typescript
export const KnowledgeItemDtoSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  summary: z.string(),
  scope: z.object({ type: z.string(), id: z.string() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  metadata: z.record(z.string(), z.unknown()),
});
export type KnowledgeItemDto = z.infer<typeof KnowledgeItemDtoSchema>;

export const KnowledgeTreeNodeSchema = z.object({
  scope: z.string(),
  scopeId: z.string(),
  type: z.string(),
  count: z.number(),
});
export type KnowledgeTreeNode = z.infer<typeof KnowledgeTreeNodeSchema>;

export const ApiKeyDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ApiKeyDto = z.infer<typeof ApiKeyDtoSchema>;

export const DashboardOverviewDtoSchema = z.object({
  continuityHealth: z.object({
    resumeCallRate: z.number(),
    openCommitments: z.number(),
    staleFacts: z.number(),
  }),
  exceptions: z.array(z.object({
    id: z.string(),
    type: z.string(),
    message: z.string(),
    at: z.string(),
  })),
  recentActivity: z.array(z.object({
    id: z.string(),
    eventType: z.string(),
    actorId: z.string().nullable(),
    summary: z.string(),
    at: z.string(),
  })),
  quickActions: z.array(z.object({
    label: z.string(),
    count: z.number(),
    href: z.string(),
  })),
});
export type DashboardOverviewDto = z.infer<typeof DashboardOverviewDtoSchema>;

export const PaginatedResponseSchema = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    total: z.number(),
    page: z.number(),
    limit: z.number(),
  });

export const SettingsProfileDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  linkedProviders: z.array(z.string()),
});
export type SettingsProfileDto = z.infer<typeof SettingsProfileDtoSchema>;

export const SettingsSubscriptionDtoSchema = z.object({
  plan: z.string().nullable(),
  status: z.string().nullable(),
  usage: z.object({ current: z.number(), limit: z.number().nullable() }).nullable(),
  currentPeriodEnd: z.string().nullable(),
  nextBillingDate: z.string().nullable(),
});
export type SettingsSubscriptionDto = z.infer<typeof SettingsSubscriptionDtoSchema>;

export const SettingsWorkspaceDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  memberCount: z.number(),
  plan: z.string(),
  createdAt: z.string(),
});
export type SettingsWorkspaceDto = z.infer<typeof SettingsWorkspaceDtoSchema>;

export const BillingPlanDtoSchema = z.object({
  plan: z.string().nullable(),
  status: z.string().nullable(),
  usage: z.object({ current: z.number(), limit: z.number().nullable() }).nullable(),
  currentPeriodEnd: z.string().nullable(),
  nextBillingDate: z.string().nullable(),
  variantId: z.string().nullable(),
});
export type BillingPlanDto = z.infer<typeof BillingPlanDtoSchema>;

export const KnowledgeTreeDtoSchema = z.object({
  scopes: z.array(z.object({
    scope: z.string(),
    scopeId: z.string(),
    label: z.string(),
    types: z.array(KnowledgeTreeNodeSchema),
  })),
});
export type KnowledgeTreeDto = z.infer<typeof KnowledgeTreeDtoSchema>;
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/contracts test`
Expected: All tests PASS.

- [ ] **Step 7: Run full typecheck**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm typecheck`
Expected: FAIL on `services/platform-api/src/modules/auth/auth.service.ts` — it references the old `SessionDtoSchema` shape (`user: { id, roles }` vs new `user: { id, email, name, avatarUrl, roles }`). This is expected and will be fixed in Task 5 when auth.service.ts is rewritten. All other packages should pass.

- [ ] **Step 8: Commit**

```bash
git add packages/contracts/src/index.ts packages/contracts/src/index.test.ts
git commit -m "feat(contracts): update SessionDto, ArtifactType; add Knowledge, ApiKey, Dashboard DTOs"
```

---

## Phase 2: Auth

### Task 4: Infrastructure — Crypto + OAuth Providers + Exception Filter

**Files:**
- Create: `services/platform-api/src/infra/crypto.ts`
- Create: `services/platform-api/src/infra/oauth/types.ts`
- Create: `services/platform-api/src/infra/oauth/google.ts`
- Create: `services/platform-api/src/infra/oauth/github.ts`
- Create: `services/platform-api/src/infra/filters/global-exception.filter.ts`
- Modify: `services/platform-api/package.json`
- Modify: `services/platform-api/src/main.ts`

- [ ] **Step 1: Add dependencies**

In `services/platform-api/package.json`, add to `dependencies`:

```json
"@nestjs/throttler": "^6.0.0",
"@one-brain/auth-middleware": "workspace:*",
"@one-brain/storage": "workspace:*",
"cookie-parser": "^1.4.6",
"jsonwebtoken": "^9.0.2"
```

Add to `devDependencies` (create if absent):

```json
"@types/cookie-parser": "^1.4.7",
"@types/jsonwebtoken": "^9.0.7"
```

Run: `pnpm install`

- [ ] **Step 2: Create OAuth types**

Create `services/platform-api/src/infra/oauth/types.ts`:

```typescript
export type OAuthProfile = {
  provider: "google" | "github";
  providerAccountId: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
};

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string | null;
};
```

- [ ] **Step 3: Create crypto utility**

Create `services/platform-api/src/infra/crypto.ts`:

```typescript
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function getKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error("ENCRYPTION_KEY must be a 64-char hex string (32 bytes)");
  }
  return Buffer.from(hex, "hex");
}

export function encrypt(plaintext: string): string {
  const key = getKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decrypt(ciphertext: string): string {
  const key = getKey();
  const buf = Buffer.from(ciphertext, "base64");
  const iv = buf.subarray(0, IV_LENGTH);
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const encrypted = buf.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final("utf8");
}
```

- [ ] **Step 4: Create Google OAuth provider**

Create `services/platform-api/src/infra/oauth/google.ts`:

```typescript
import type { OAuthProfile, OAuthTokens } from "./types.js";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

export function buildGoogleAuthUrl(state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "offline",
    prompt: "consent",
  });
  return `${GOOGLE_AUTH_URL}?${params}`;
}

export async function exchangeGoogleCode(code: string, redirectUri: string): Promise<OAuthTokens> {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed: ${res.status}`);
  const data = await res.json() as { access_token: string; refresh_token?: string };
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? null };
}

export async function fetchGoogleProfile(accessToken: string): Promise<OAuthProfile> {
  const res = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Google userinfo failed: ${res.status}`);
  const data = await res.json() as { id: string; email: string; name?: string; picture?: string };
  return {
    provider: "google",
    providerAccountId: data.id,
    email: data.email,
    name: data.name ?? null,
    avatarUrl: data.picture ?? null,
  };
}
```

- [ ] **Step 5: Create GitHub OAuth provider**

Create `services/platform-api/src/infra/oauth/github.ts`:

```typescript
import type { OAuthProfile, OAuthTokens } from "./types.js";

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

export function buildGithubAuthUrl(state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID!,
    redirect_uri: redirectUri,
    scope: "read:user user:email",
    state,
  });
  return `${GITHUB_AUTH_URL}?${params}`;
}

export async function exchangeGithubCode(code: string, redirectUri: string): Promise<OAuthTokens> {
  const res = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      code,
      client_id: process.env.GITHUB_CLIENT_ID!,
      client_secret: process.env.GITHUB_CLIENT_SECRET!,
      redirect_uri: redirectUri,
    }),
  });
  if (!res.ok) throw new Error(`GitHub token exchange failed: ${res.status}`);
  const data = await res.json() as { access_token: string; refresh_token?: string };
  if (!data.access_token) throw new Error("GitHub token exchange returned no access_token");
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? null };
}

export async function fetchGithubProfile(accessToken: string): Promise<OAuthProfile> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

  const [userRes, emailsRes] = await Promise.all([
    fetch(GITHUB_USER_URL, { headers }),
    fetch(GITHUB_EMAILS_URL, { headers }),
  ]);
  if (!userRes.ok) throw new Error(`GitHub user fetch failed: ${userRes.status}`);

  const user = await userRes.json() as { id: number; name?: string; avatar_url?: string; email?: string };
  let email = user.email ?? null;

  if (!email && emailsRes.ok) {
    const emails = await emailsRes.json() as Array<{ email: string; primary: boolean; verified: boolean }>;
    const primary = emails.find((e) => e.primary && e.verified);
    email = primary?.email ?? emails[0]?.email ?? null;
  }

  if (!email) throw new Error("GitHub account has no verified email");

  return {
    provider: "github",
    providerAccountId: String(user.id),
    email,
    name: user.name ?? null,
    avatarUrl: user.avatar_url ?? null,
  };
}
```

- [ ] **Step 6: Create global exception filter**

Create `services/platform-api/src/infra/filters/global-exception.filter.ts`:

```typescript
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from "@nestjs/common";
import type { Response } from "express";
import { ZodError } from "zod";

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message = typeof body === "string" ? body : (body as { message?: string }).message ?? exception.message;
      response.status(status).json({ error: exception.name, message, statusCode: status });
      return;
    }

    if (exception instanceof ZodError) {
      response.status(422).json({
        error: "VALIDATION_ERROR",
        message: exception.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; "),
        statusCode: 422,
      });
      return;
    }

    const isProduction = process.env.NODE_ENV === "production";
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: "INTERNAL_ERROR",
      message: isProduction ? "Internal server error" : (exception as Error).message,
      statusCode: 500,
    });
  }
}
```

- [ ] **Step 7: Update main.ts — add cookie parser + exception filter**

In `services/platform-api/src/main.ts`, add imports and apply:

```typescript
import cookieParser from "cookie-parser";
import { GlobalExceptionFilter } from "./infra/filters/global-exception.filter.js";
```

Update the CORS `allowedHeaders` to include `x-api-key`:

```typescript
allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
```

After `app.useGlobalPipes(...)`, add:

```typescript
app.use(cookieParser());
app.useGlobalFilters(new GlobalExceptionFilter());
```

- [ ] **Step 8: Run typecheck**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api typecheck`
Expected: PASS

- [ ] **Step 9: Commit**

```bash
git add services/platform-api/
git commit -m "feat(platform-api): add crypto, OAuth providers, global exception filter, cookie parser"
```

### Task 5: Auth Service — Real OAuth + Session

**Files:**
- Modify: `services/platform-api/src/modules/auth/auth.service.ts`
- Modify: `services/platform-api/src/modules/auth/auth.controller.ts`
- Modify: `services/platform-api/src/modules/auth/guards/jwt-auth.guard.ts`
- Modify: `services/platform-api/src/modules/auth/types/auth-request-context.ts`
- Create: `services/platform-api/src/modules/auth/auth.service.test.ts`

- [ ] **Step 1: Write auth service tests**

Create `services/platform-api/src/modules/auth/auth.service.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";

describe("auth service logic", () => {
  it("signs a valid JWT with expected claims", () => {
    const userId = randomUUID();
    const tenantId = randomUUID();
    const token = jwt.sign(
      { sub: userId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"] },
      JWT_SECRET,
      { expiresIn: "7d" }
    );
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    expect(decoded.sub).toBe(userId);
    expect(decoded.tenant_id).toBe(tenantId);
  });

  it("rejects expired tokens", () => {
    const token = jwt.sign({ sub: "u1", tenant_id: "t1", roles: [], scopes: [] }, JWT_SECRET, { expiresIn: "-1s" });
    expect(() => jwt.verify(token, JWT_SECRET)).toThrow();
  });

  it("rejects tokens with wrong secret", () => {
    const token = jwt.sign({ sub: "u1", tenant_id: "t1", roles: [], scopes: [] }, "wrong-secret");
    expect(() => jwt.verify(token, JWT_SECRET)).toThrow();
  });
});
```

- [ ] **Step 2: Run tests to verify they pass**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api test`
Expected: PASS

- [ ] **Step 3: Update SessionUserContext type**

In `services/platform-api/src/modules/auth/types/auth-request-context.ts`, add `email` field:

```typescript
export type SessionUserContext = {
  id: string;
  email: string;
  tenantId: string;
  roles: string[];
  scopes: string[];
  exp: number;
  iat: number;
  jti: string;
};
```

- [ ] **Step 4: Rewrite auth.service.ts**

Replace the entire content of `services/platform-api/src/modules/auth/auth.service.ts` with the real OAuth implementation. Key methods:

- `buildOauthStart(provider, redirectUri)` — builds auth URL, returns `{ url, state }`. State stored in cookie by controller.
- `handleOauthCallback(provider, code, redirectUri)` — exchanges code, fetches profile, upserts User/OAuthAccount/Tenant, signs JWT.
- `parseSessionFromCookie(token)` — verifies JWT, returns SessionUserContext.
- `buildSession(sessionUser)` — hydrates from DB (User + Tenant + Subscription).

The service should use:
- `buildGoogleAuthUrl` / `exchangeGoogleCode` / `fetchGoogleProfile` from `../../infra/oauth/google.js`
- `buildGithubAuthUrl` / `exchangeGithubCode` / `fetchGithubProfile` from `../../infra/oauth/github.js`
- `encrypt` from `../../infra/crypto.js` for storing OAuth tokens
- `PrismaService` for all DB operations
- `jwt.sign` / `jwt.verify` from `jsonwebtoken` directly (drop the `verifyJwt` import from `@one-brain/auth-middleware` — the platform API manages its own JWT lifecycle including cookie-based sessions, which differs from the MCP auth path)

Account resolution logic (in `handleOauthCallback`):
1. Look up `OAuthAccount` by `(provider, providerAccountId)`
2. If found → load User + first membership
3. If not → look up User by email
   - If exists → create OAuthAccount linking provider
   - If not → create User + OAuthAccount + Tenant (uuid) + UserTenantMembership(owner)
4. Sign JWT with `{ sub: userId, tenant_id: tenantId, roles, scopes, exp: 7d }`
5. Return `{ token, redirectUrl }`

- [ ] **Step 5: Rewrite auth.controller.ts**

Update `services/platform-api/src/modules/auth/auth.controller.ts`:

- `POST /auth/oauth/:provider/start` — calls service, sets `oauth_state` httpOnly cookie (5 min maxAge), returns `{ url }`
- `GET /auth/oauth/:provider/callback` — reads `oauth_state` cookie, validates against `state` query param, calls service `handleOauthCallback`, sets `session` httpOnly cookie with JWT (7 day maxAge), clears `oauth_state` cookie, redirects to `${OAUTH_CALLBACK_BASE_URL}/dashboard`
- `GET /auth/session` — reads `session` cookie (or Authorization header), calls service, returns SessionDto
- `POST /auth/logout` — clears `session` cookie, returns `{ ok: true }`

Use `@Res()` from `@nestjs/common` for cookie operations.

- [ ] **Step 6: Update JwtAuthGuard to read cookies**

In `services/platform-api/src/modules/auth/guards/jwt-auth.guard.ts`, update `canActivate` to check both:
1. `Authorization: Bearer <token>` header (existing)
2. `session` cookie (new)

```typescript
const token = normalizedHeader?.replace("Bearer ", "") ?? request.cookies?.session;
```

This requires the request type to include `cookies`. Update `RequestWithAuthContext` in `types/auth-request-context.ts`:

```typescript
export type RequestWithAuthContext = {
  headers: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string>;
  sessionUser?: SessionUserContext;
  tenantContext?: TenantContext;
};
```

Note: when using `@Res()` in the controller for cookie operations, use `@Res({ passthrough: true })` to preserve NestJS automatic response serialization.

- [ ] **Step 7: Run typecheck and tests**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api typecheck && pnpm --filter @one-brain/platform-api test`
Expected: PASS

- [ ] **Step 8: Commit**

```bash
git add services/platform-api/src/modules/auth/
git commit -m "feat(auth): implement real OAuth code exchange, JWT cookie sessions, account resolution"
```

### Task 6: API Key Guard

**Files:**
- Create: `services/platform-api/src/modules/auth/guards/api-key.guard.ts`
- Modify: `services/platform-api/src/modules/auth/auth.module.ts`

- [ ] **Step 1: Create API key guard**

Create `services/platform-api/src/modules/auth/guards/api-key.guard.ts`:

```typescript
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { PrismaService } from "../../../infra/prisma/prisma.service.js";
import type { RequestWithAuthContext } from "../types/auth-request-context.js";

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthContext>();
    const apiKey = request.headers["x-api-key"];
    const key = typeof apiKey === "string" ? apiKey : Array.isArray(apiKey) ? apiKey[0] : undefined;

    if (!key?.startsWith("ob_live_")) return false;

    const hashedKey = createHash("sha256").update(key).digest("hex");
    const record = await this.prisma.client.apiKey.findFirst({
      where: { hashedKey, revokedAt: null },
      include: {
        user: { select: { id: true, email: true } },
        tenant: { select: { id: true } },
      },
    });

    if (!record) throw new UnauthorizedException("INVALID_API_KEY");

    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId: record.userId, tenantId: record.tenantId } },
    });

    request.sessionUser = {
      id: record.userId,
      email: record.user.email,
      tenantId: record.tenantId,
      roles: [membership?.role ?? "member"],
      scopes: ["brain.read", "brain.write"],
      exp: 0,
      iat: 0,
      jti: "",
    };

    // Fire-and-forget lastUsedAt update
    this.prisma.client.apiKey.update({
      where: { id: record.id },
      data: { lastUsedAt: new Date() },
    }).catch((err: Error) => {
      console.error("[api-key-guard] lastUsedAt update failed:", err.message);
    });

    return true;
  }
}
```

- [ ] **Step 2: Export ApiKeyGuard from auth module**

In `services/platform-api/src/modules/auth/auth.module.ts`, add `ApiKeyGuard` to `providers` and `exports`.

- [ ] **Step 3: Run typecheck**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api typecheck`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add services/platform-api/src/modules/auth/
git commit -m "feat(auth): add API key guard for agent authentication"
```

---

## Phase 3: Settings

### Task 7: Settings Service — Real DB Queries

**Files:**
- Modify: `services/platform-api/src/modules/settings/settings.service.ts`
- Modify: `services/platform-api/src/modules/settings/settings.controller.ts`
- Modify: `services/platform-api/src/modules/settings/dto/settings-profile.dto.ts`
- Create: `services/platform-api/src/modules/settings/settings.service.test.ts`

- [ ] **Step 1: Write settings service tests**

Test that `getProfile` returns user data, `updateProfile` changes name, `getSubscription` returns plan info, `getWorkspace` returns tenant + member count.

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Replace settings DTOs**

Replace `settings-profile.dto.ts` with the new shape (`id, email, name, avatarUrl, linkedProviders`). Update subscription and workspace DTOs similarly.

- [ ] **Step 4: Rewrite settings.service.ts**

Replace all hardcoded data with Prisma queries:
- `getProfile(userId)` → `prisma.user.findUnique` + `prisma.oauthAccount.findMany` for linked providers
- `updateProfile(userId, data)` → `prisma.user.update({ where: { id: userId }, data: { name: data.name } })`
- `getSubscription(tenantId)` → `prisma.subscription.findUnique` + `prisma.usageRecord.findFirst` (current period)
- `getWorkspace(tenantId)` → `prisma.tenant.findUnique` + `prisma.userTenantMembership.count`
- `exportData(tenantId)` → in-process async task, returns `{ jobId, status: 'accepted' }`
- `deleteAccount(userId, tenantId)` → `prisma.user.update({ status: 'inactive' })` + revoke all keys + cancel subscription

- [ ] **Step 5: Update settings.controller.ts**

Wire each endpoint to the new service methods using `@CurrentUser()` and `@CurrentTenant()` decorators to get authenticated context.

- [ ] **Step 6: Run tests to verify they pass**

- [ ] **Step 7: Run typecheck**

- [ ] **Step 8: Commit**

```bash
git commit -m "feat(settings): replace hardcoded settings with real DB queries"
```

---

## Phase 4: Dashboard

### Task 8: Dashboard Service — Real Aggregation Queries

**Files:**
- Modify: `services/platform-api/src/modules/dashboard/dashboard.service.ts`
- Modify: `services/platform-api/src/modules/dashboard/dto/dashboard-overview.dto.ts`
- Create: `services/platform-api/src/modules/dashboard/dashboard.service.test.ts`

- [ ] **Step 1: Write dashboard service tests**

Test that `getOverview` returns correct structure with `continuityHealth`, `exceptions`, `recentActivity`, `quickActions`.

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Replace dashboard DTO**

Replace with the new shape from spec.

- [ ] **Step 4: Rewrite dashboard.service.ts**

Replace hardcoded data with real queries:
- `resumeCallRate` — count `eventType = 'tool_call.brain.resume_state'` / total `tool_call.*` events in last 30d
- `openCommitments` — `prisma.commitment.count({ where: { tenantId, status: 'open' } })`
- `staleFacts` — `prisma.fact.count({ where: { tenantId, OR: [{ validUntil: { lt: thirtyDaysFromNow } }, { confidence: { lt: 0.5 } }] } })`
- `exceptions` — `prisma.eventLog.findMany({ where: { tenantId, eventType: { startsWith: 'error.' } }, orderBy: { createdAt: 'desc' }, take: 10 })` + `prisma.projectionJob.findMany({ where: { tenantId, status: 'failed' }, take: 5 })`
- `recentActivity` — `prisma.eventLog.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 20 })`
- `quickActions` — computed from the counts above

- [ ] **Step 5: Run tests, typecheck**

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(dashboard): replace hardcoded dashboard with real DB aggregations"
```

---

## Phase 5: Knowledge

### Task 9: Knowledge Service — Polymorphic CRUD

**Files:**
- Modify: `services/platform-api/src/modules/knowledge/knowledge.service.ts`
- Modify: `services/platform-api/src/modules/knowledge/knowledge.controller.ts`
- Modify: `services/platform-api/src/modules/knowledge/dto/knowledge.dto.ts`
- Create: `services/platform-api/src/modules/knowledge/knowledge.service.test.ts`

- [ ] **Step 1: Write knowledge service tests**

Test: `getTree` returns counts, `getItems` routes to correct table by type, `createItem` creates in correct table, `archiveItem` uses correct strategy per type.

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Replace knowledge DTOs**

Replace with `KnowledgeItemDtoSchema` shape and paginated response.

- [ ] **Step 4: Implement `getTree(tenantId, userId)`**

Runs parallel count queries across all tables. Uses derived scope for facts/decisions/tasks (storedBy = userId → Mine, projectId not null → Team, else → Org). Uses native scopeType for conventions/artifacts.

- [ ] **Step 5: Implement `getItems(type, scope, query, page, limit, tenantId, userId)`**

Routes to correct table based on `type`. For artifact types (skill/doc/data/template/persona), filters by `artifactType`. Applies tenant, scope, and text search filters. Returns paginated `KnowledgeItem[]`.

- [ ] **Step 6: Implement `getItem(id, type, tenantId)`**

Reads full record from appropriate table.

- [ ] **Step 7: Implement `createItem(type, data, tenantId, userId)`**

Routes to correct table. For artifacts: stores content in S3 via `@one-brain/storage`, creates DB record.

- [ ] **Step 8: Implement `updateItem(id, type, data, tenantId)`**

Updates in correct table. For artifacts: re-uploads to S3 if content changed.

- [ ] **Step 9: Implement lifecycle actions**

- `archiveItem` — type-specific: facts → validUntil=now(), artifacts → visibility='archived', tasks/decisions → status='archived', conventions → value prefixed with `[ARCHIVED]`
- `restoreItem` — reverses archive
- `duplicateItem` — copies record with new ID, copies S3 object for artifacts
- `moveItem` — changes scope fields, enforces role check for org promotion

- [ ] **Step 10: Update knowledge.controller.ts**

Wire all endpoints. Apply `JwtAuthGuard` and `TenantGuard` to all routes.

- [ ] **Step 11: Run tests, typecheck**

- [ ] **Step 12: Commit**

```bash
git commit -m "feat(knowledge): implement polymorphic CRUD across facts, decisions, tasks, conventions, artifacts"
```

---

## Phase 6: Connect

### Task 10: Connect Service — API Key Management

**Files:**
- Modify: `services/platform-api/src/modules/connect/connect.service.ts`
- Modify: `services/platform-api/src/modules/connect/connect.controller.ts`
- Modify: `services/platform-api/src/modules/connect/dto/mcp-config.dto.ts`
- Create: `services/platform-api/src/modules/connect/connect.service.test.ts`

- [ ] **Step 1: Write connect service tests**

Test: `createKey` returns plaintext key and stores hash, `listKeys` never returns full key, `revokeKey` sets revokedAt, `getMcpConfig` returns redacted config.

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Rewrite connect.service.ts**

- `createKey(tenantId, userId, name)` — generates `ob_live_` + 32 random hex bytes, stores SHA-256 hash + first 12 chars as prefix. Returns `{ id, name, key }` with plaintext once.
- `listKeys(tenantId)` — `prisma.apiKey.findMany({ where: { tenantId } })`, maps to ApiKeyDto (no full key)
- `revokeKey(id, tenantId)` — `prisma.apiKey.update({ where: { id }, data: { revokedAt: new Date() } })`
- `getMcpConfig(tenantId)` — builds MCP JSON with redacted key from first active key's prefix

- [ ] **Step 4: Update connect.controller.ts**

Add new routes:
- `GET /connect/keys` — lists keys
- `POST /connect/keys` — creates key
- `DELETE /connect/keys/:id` — revokes key

- [ ] **Step 5: Run tests, typecheck**

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(connect): implement real API key generation, listing, and revocation"
```

---

## Phase 7: Billing

### Task 11: Billing Module — Lemon Squeezy Integration

**Files:**
- Create: `services/platform-api/src/modules/billing/billing.module.ts`
- Create: `services/platform-api/src/modules/billing/billing.controller.ts`
- Create: `services/platform-api/src/modules/billing/billing.service.ts`
- Create: `services/platform-api/src/modules/billing/billing.service.test.ts`
- Modify: `services/platform-api/src/app.module.ts`

- [ ] **Step 1: Write billing service tests**

Test: `getPlan` returns subscription + usage, `createCheckoutSession` returns URL, webhook handler upserts subscription. Mock Lemon Squeezy API calls.

- [ ] **Step 2: Run tests to verify they fail**

- [ ] **Step 3: Create billing.service.ts**

- `getPlan(tenantId)` — reads `Subscription` + current `UsageRecord`
- `createCheckoutSession(tenantId, variantId)` — calls Lemon Squeezy `POST /v1/checkouts` API
- `createPortalSession(tenantId)` — calls Lemon Squeezy customer portal API
- `handleWebhook(body, signature)` — verifies HMAC signature, handles `subscription_created`, `subscription_updated`, `subscription_cancelled`, `subscription_payment_success`

- [ ] **Step 4: Create billing.controller.ts**

- `GET /billing/plan` — requires auth
- `POST /billing/checkout-session` — requires auth
- `POST /billing/portal-session` — requires auth
- `POST /billing/webhooks/lemonsqueezy` — NO auth guards, uses webhook signature verification

- [ ] **Step 5: Create billing.module.ts**

Standard NestJS module importing PrismaModule.

- [ ] **Step 6: Register BillingModule in app.module.ts**

Add `BillingModule` to imports array.

- [ ] **Step 7: Run tests, typecheck**

- [ ] **Step 8: Commit**

```bash
git commit -m "feat(billing): add Lemon Squeezy integration with checkout, portal, webhooks"
```

---

## Phase 8: Final Integration

### Task 12: Rate Limiting + .env.example + Full Validation

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Configure ThrottlerModule in app.module.ts**

In `services/platform-api/src/app.module.ts`, add:

```typescript
import { ThrottlerModule } from '@nestjs/throttler';
```

Add to imports array:

```typescript
ThrottlerModule.forRoot([
  { name: 'default', ttl: 60000, limit: 100 },
  { name: 'auth', ttl: 60000, limit: 10 },
  { name: 'key-creation', ttl: 60000, limit: 5 },
]),
```

Then apply `@UseGuards(ThrottlerGuard)` with `@Throttle({ auth: { ttl: 60000, limit: 10 } })` on auth controller endpoints and `@Throttle({ 'key-creation': { ttl: 60000, limit: 5 } })` on `POST /connect/keys`.

- [ ] **Step 2: Add all new env vars to .env.example**

```bash
# OAuth providers
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
OAUTH_CALLBACK_BASE_URL=http://localhost:3000

# Token encryption (generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
ENCRYPTION_KEY=

# Lemon Squeezy billing
LEMONSQUEEZY_API_KEY=
LEMONSQUEEZY_WEBHOOK_SECRET=
LEMONSQUEEZY_STORE_ID=
```

- [ ] **Step 3: Run full validation**

Run: `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm validate`
Expected: All lint, typecheck, tests, migration check, and eval gates pass.

- [ ] **Step 4: Commit**

```bash
git add .env.example services/platform-api/src/app.module.ts
git commit -m "chore: add rate limiting, OAuth/encryption/billing env vars"
```

### Task 13: Update Living Plan

**Files:**
- Modify: `docs/PLATFORM_API_LIVING_PLAN.md`

- [ ] **Step 1: Update checkboxes to reflect actual implementation status**

Reset all misleading `[x]` marks on stub implementations. Mark truly completed items. Reference the spec document for current design decisions.

- [ ] **Step 2: Commit**

```bash
git add docs/PLATFORM_API_LIVING_PLAN.md
git commit -m "docs: update Platform API living plan to reflect V1 implementation"
```
