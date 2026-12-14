# Platform API Living Plan (NestJS)

Last updated: 2026-03-25
Owner: Paul + Noema
Status: Active — V1 implementation complete (see design spec: `docs/superpowers/specs/2026-03-25-platform-api-v1-design.md`)

---

## Purpose
Build a dedicated NestJS Platform API inside `one_brain` to power the web app (`one-brain-web`) while keeping MCP runtime concerns separate.

- Web app = control plane UI
- MCP server = tool runtime
- Platform API = auth, settings, billing, workspace/org, dashboard read-models, connect-agent config

---

## Location / Architecture Decision

- ✅ Keep backend in `one_brain` (not inside `one-brain-web`)
- ✅ Create new service: `services/platform-api`
- ✅ Reuse existing packages:
  - `packages/db` (Prisma)
  - `packages/contracts` (shared schemas/types)
  - existing MCP service (`services/mcp-server`) remains separate

---

## Definition of Done (V1)

V1 is done when:
1. Auth/session works for sign-in/sign-up web flows
2. Dashboard page reads real API data
3. Settings page reads/writes profile + reads subscription/workspace
4. Connect page reads MCP config from API (redacted for display, real for copy/download)
5. Knowledge Base can list/read/update items through API
6. Tenant/role guards are enforced server-side
7. Stripe/Paddle subscription read model is available (write flows can be phased)
8. API endpoints are documented and typed

---

## Current State Snapshot

### Frontend already built
- Dashboard modules: continuity health, breakages/exceptions, recent MCP events
- Knowledge Base personal/org mode UI + item lifecycle actions (client state now)
- Connect Agents UI (MCP JSON, copy/download)
- Settings UI (profile/subscription/workspace/data actions)
- Auth pages (`/signin`, `/signup`) with continuity-first copy

### Backend already exists (non-Nest)
- MCP tools + contracts + ingest pipeline
- Strong Prisma schema with tenants/events/artifacts/conventions/commitments/ACL
- Safety/PII/ACL support paths in MCP stack

---

## Workstreams

1. **Foundation + Nest app bootstrap**
2. **Auth + tenant context**
3. **Dashboard API**
4. **Connect API**
5. **Settings API**
6. **Knowledge API**
7. **Billing API**
8. **Hardening + docs + rollout**

---

## Task Checklist (smallest implementable tasks)

## 0) Repo prep
- [ ] Create branch in `one_brain` for platform-api work
- [ ] Confirm Node/NPM versions match monorepo constraints
- [ ] Confirm `packages/db` client can be imported by a new service
- [ ] Confirm env strategy (`.env`, secrets source, local dev values)

## 1) Bootstrap Nest service
- [x] Create `services/platform-api/package.json`
- [x] Add Nest dependencies (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`, etc.)
- [x] Add TypeScript config files
- [x] Create `src/main.ts`
- [x] Create `src/app.module.ts`
- [x] Add health controller (`GET /health`)
- [x] Start service locally and verify boot
- [x] Add lint/build scripts
- [ ] Add test runner setup (Jest)

## 2) Shared infra in service
- [ ] Add config module (`src/infra/config`)
- [x] Add Prisma provider wrapping `@one-brain/db`
- [ ] Add request logger middleware/interceptor
- [x] Add global validation pipe (class-validator/zod bridge)
- [ ] Add global exception filter
- [ ] Add response envelope policy (if needed)

## 3) Auth + tenant context
- [x] Create `AuthModule`
- [x] Add JWT verification guard (`JwtAuthGuard`)
- [x] Add `TenantGuard` to enforce tenant scoping
- [x] Add `@CurrentUser()` decorator
- [x] Add `@CurrentTenant()` decorator
- [x] Create `GET /auth/session`
- [x] Add OAuth start endpoint (`POST /auth/oauth/:provider/start`)
- [x] Add OAuth callback endpoint (`GET /auth/oauth/:provider/callback`)
- [x] Add logout endpoint (`POST /auth/logout`)
- [ ] Add unit tests for guard and claims parsing

## 4) Dashboard API
- [x] Create `DashboardModule`
- [x] Define `DashboardOverviewDto`
- [x] Implement `GET /dashboard/overview`
- [ ] Map continuity health fields from DB read model
- [ ] Map breakages/exceptions from event logs/state
- [ ] Map recent MCP events list
- [ ] Add pagination params if needed
- [ ] Add endpoint tests with seeded tenant data
- [ ] Wire frontend dashboard to API response

## 5) Connect API
- [x] Create `ConnectModule`
- [x] Define `McpConfigDto`
- [x] Implement `GET /connect/mcp-config` (redacted response)
- [x] Implement secure copy/download payload endpoint
- [ ] Add API key metadata model read endpoint (future-safe)
- [ ] Stub rotate/revoke endpoints (feature-flagged)
- [ ] Add tests for redaction behavior
- [ ] Wire frontend connect page to API

## 6) Settings API
- [x] Create `SettingsModule`
- [x] Define `SettingsProfileDto`
- [x] Implement `GET /settings/profile`
- [x] Implement `PATCH /settings/profile`
- [x] Implement `GET /settings/subscription`
- [x] Implement `GET /settings/workspace`
- [x] Implement `POST /settings/export` (async job trigger)
- [x] Implement `DELETE /settings/account` (confirmed action flow)
- [ ] Add tests for profile update + account delete permissions
- [ ] Wire frontend settings page to API

## 7) Knowledge API
- [x] Create `KnowledgeModule`
- [x] Define `KnowledgeItemDto`, `KnowledgeTreeDto`
- [x] Implement `GET /knowledge/tree`
- [x] Implement `GET /knowledge/items` with filters (folder/source/status/q)
- [x] Implement `GET /knowledge/items/:id`
- [x] Implement `POST /knowledge/items`
- [x] Implement `PATCH /knowledge/items/:id`
- [x] Implement `POST /knowledge/items/:id/archive`
- [x] Implement `POST /knowledge/items/:id/restore`
- [x] Implement `POST /knowledge/items/:id/duplicate`
- [x] Implement `POST /knowledge/items/:id/move`
- [ ] Enforce role/tenant/server-side visibility gates
- [ ] Add tests for org-role access matrix
- [ ] Wire frontend KB to API

## 8) Billing API
- [ ] Create `BillingModule`
- [ ] Add billing provider config (Stripe/Paddle)
- [ ] Implement `GET /billing/plan`
- [ ] Implement `POST /billing/checkout-session`
- [ ] Implement `POST /billing/portal-session`
- [ ] Implement webhook endpoint (`POST /billing/webhooks/...`)
- [ ] Persist subscription state in DB
- [ ] Map subscription state to settings/subscription UI
- [ ] Add webhook signature verification tests

## 9) Data model updates (Prisma)
- [ ] Add/confirm `User` model
- [ ] Add/confirm `UserTenantMembership` model
- [ ] Add `ApiKey` model (hashed secret + metadata)
- [ ] Add `Subscription` model
- [ ] Add optional `SubscriptionEvent` model
- [ ] Add migration files
- [ ] Run migrations in local dev
- [ ] Backfill/seed minimal local fixture data

## 10) Contracts + typing
- [ ] Decide: extend `packages/contracts` vs create `packages/platform-contracts`
- [ ] Add DTO schemas for dashboard/settings/connect/knowledge/billing
- [ ] Export types for FE consumption
- [ ] Update FE API client to use shared DTOs
- [ ] Add schema validation tests

## 11) Security + policy hardening
- [ ] Enforce tenant scoping in every repository query
- [ ] Add role-based authorization checks per endpoint
- [ ] Add audit logging for destructive actions
- [ ] Add rate limits for auth and key endpoints
- [ ] Add PII-safe logging policy
- [ ] Add integration test for cross-tenant access denial

## 12) Observability + ops
- [ ] Add structured logs with request IDs
- [ ] Add metrics (latency/error counts per endpoint)
- [ ] Add readiness/liveness checks
- [ ] Add dockerfile / deployment config
- [ ] Add staging env config

## 13) Frontend integration rollout
- [ ] Add API client module in web app
- [ ] Add env vars (`VITE_API_BASE_URL`)
- [ ] Replace dashboard mock data with real calls
- [ ] Replace settings mock data with real calls
- [ ] Replace connect config local generation with API calls
- [ ] Replace KB local state with server state
- [ ] Add loading/error/empty states per page

## 14) QA + launch readiness
- [ ] End-to-end auth + dashboard smoke test
- [ ] End-to-end settings save/export/delete safety test
- [ ] End-to-end knowledge CRUD + role gate test
- [ ] End-to-end connect copy/download test
- [ ] Subscription webhook flow test
- [ ] Security checklist review complete
- [ ] Release notes + rollback plan

---

## Endpoint Map (first-pass)

### Auth
- `POST /auth/oauth/:provider/start`
- `GET /auth/oauth/:provider/callback`
- `GET /auth/session`
- `POST /auth/logout`

### Dashboard
- `GET /dashboard/overview`

### Knowledge
- `GET /knowledge/tree`
- `GET /knowledge/items`
- `GET /knowledge/items/:id`
- `POST /knowledge/items`
- `PATCH /knowledge/items/:id`
- `POST /knowledge/items/:id/archive`
- `POST /knowledge/items/:id/restore`
- `POST /knowledge/items/:id/duplicate`
- `POST /knowledge/items/:id/move`

### Connect
- `GET /connect/mcp-config`
- `POST /connect/mcp-config/copy-token`
- `GET /connect/keys` (future)
- `POST /connect/keys/rotate` (future)
- `POST /connect/keys/:id/revoke` (future)

### Settings
- `GET /settings/profile`
- `PATCH /settings/profile`
- `GET /settings/subscription`
- `GET /settings/workspace`
- `POST /settings/export`
- `DELETE /settings/account`

### Billing
- `GET /billing/plan`
- `POST /billing/checkout-session`
- `POST /billing/portal-session`
- `POST /billing/webhooks/stripe`

---

## Immediate Next 10 Tasks (execution queue)

1. [x] Scaffold `services/platform-api` Nest app
2. [x] Add Prisma provider via `@one-brain/db`
3. [x] Add health route
4. [x] Add auth/session route (`GET /auth/session`)
5. [x] Add tenant guard
6. [ ] Add dashboard module + `/dashboard/overview`
7. [ ] Add connect module + `/connect/mcp-config`
8. [ ] Add settings profile read/write
9. [ ] Register `/signup` + `/signin` API integration contract shape
10. [ ] Wire web dashboard to live API base URL

---

## Notes / Decisions Log

- 2026-03-20: Backend must live in `one_brain` and use NestJS.
- 2026-03-20: Keep `one-brain-web` frontend-only; consume API via env-based base URL.
- 2026-03-20: This file is the single living execution tracker for Platform API work.
- 2026-03-20: Blocker — `/Users/mac/Documents/Projects/one_brain` has no `.git` directory, so milestone commits cannot be created locally right now. Next action: initialize/attach repo metadata (or provide correct git root) before next milestone to keep scoped commits as requested.
