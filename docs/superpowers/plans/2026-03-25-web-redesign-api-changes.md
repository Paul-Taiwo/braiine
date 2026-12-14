# Web Redesign — Backend API Changes

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add missing API fields (dashboard stats/onboarding, `type=all` knowledge query, session usage, subscription cancel on delete) required by the web app redesign.

**Architecture:** Small additions to existing NestJS Platform API services and contracts. No new modules, no new tables.

**Tech Stack:** NestJS, Prisma, Zod, Vitest

**Spec:** `docs/superpowers/specs/2026-03-25-web-app-redesign.md` (API Changes Required section)

---

## File Map

### Modified Files

| File | Changes |
|------|---------|
| `packages/contracts/src/index.ts` | Add `stats` + `onboarding` to DashboardOverviewDtoSchema, add `usage` to SessionDtoSchema |
| `services/platform-api/src/modules/dashboard/dashboard.service.ts` | Add stats + onboarding queries |
| `services/platform-api/src/modules/dashboard/dto/dashboard-overview.dto.ts` | Add stats + onboarding to DTO type |
| `services/platform-api/src/modules/knowledge/knowledge.service.ts` | Support `type=all` in getItems |
| `services/platform-api/src/modules/auth/auth.service.ts` | Add usage to buildSession |
| `services/platform-api/src/modules/settings/settings.service.ts` | Call billing cancel on deleteAccount |

---

## Task 1: Dashboard Stats + Onboarding Status

**Files:**
- Modify: `services/platform-api/src/modules/dashboard/dashboard.service.ts`
- Modify: `services/platform-api/src/modules/dashboard/dto/dashboard-overview.dto.ts`
- Modify: `packages/contracts/src/index.ts`

- [ ] **Step 1: Update dashboard DTO type**

In `services/platform-api/src/modules/dashboard/dto/dashboard-overview.dto.ts`, add to the type:

```typescript
  stats: {
    activeSkills: number;
    sessionsThisWeek: number;
    teamMembers: number;
  };
  onboarding: {
    hasApiKey: boolean;
    hasKnowledge: boolean;
    hasFirstEvent: boolean;
  };
```

- [ ] **Step 2: Update contracts DashboardOverviewDtoSchema**

In `packages/contracts/src/index.ts`, find `DashboardOverviewDtoSchema` and add these two fields to the `z.object`:

```typescript
  stats: z.object({
    activeSkills: z.number(),
    sessionsThisWeek: z.number(),
    teamMembers: z.number(),
  }),
  onboarding: z.object({
    hasApiKey: z.boolean(),
    hasKnowledge: z.boolean(),
    hasFirstEvent: z.boolean(),
  }),
```

- [ ] **Step 3: Add stats + onboarding queries to dashboard service**

In `services/platform-api/src/modules/dashboard/dashboard.service.ts`, add these queries to the existing `Promise.all` block:

```typescript
      // Active skills
      this.prisma.client.artifact.count({
        where: { tenantId, artifactType: 'skill', visibility: { not: 'archived' } },
      }),
      // Sessions this week (distinct actor+date combos)
      this.prisma.client.eventLog.findMany({
        where: { tenantId, createdAt: { gte: sevenDaysAgo } },
        distinct: ['actorId'],
        select: { actorId: true },
      }),
      // Team members
      this.prisma.client.userTenantMembership.count({
        where: { tenantId },
      }),
      // Has API key
      this.prisma.client.apiKey.count({
        where: { tenantId, revokedAt: null },
      }),
      // Has knowledge (any fact, convention, or artifact)
      this.prisma.client.fact.count({ where: { tenantId }, take: 1 }),
      // Has first event
      this.prisma.client.eventLog.count({ where: { tenantId }, take: 1 }),
```

Then add a `sevenDaysAgo` variable:
```typescript
const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
```

Destructure the new results and build the response:

```typescript
    return {
      continuityHealth: { ... },
      exceptions,
      recentActivity,
      quickActions,
      stats: {
        activeSkills,
        sessionsThisWeek: sessionsActors.length,
        teamMembers,
      },
      onboarding: {
        hasApiKey: apiKeyCount > 0,
        hasKnowledge: factCount > 0,
        hasFirstEvent: eventCount > 0,
      },
    };
```

- [ ] **Step 4: Run typecheck**

Run: `cd /Users/mac/Documents/Projects/one_brain && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/index.ts services/platform-api/src/modules/dashboard/
git commit -m "feat(dashboard): add stats and onboarding status to overview endpoint"
```

---

## Task 2: Knowledge `type=all` Query

**Files:**
- Modify: `services/platform-api/src/modules/knowledge/knowledge.service.ts`

- [ ] **Step 1: Update getItems to handle type=all**

In `knowledge.service.ts`, update the `getItems` method. When `type` is `'all'` or empty, query across all tables and merge:

```typescript
  async getItems(
    tenantId: string,
    userId: string,
    type: string,
    scope: string | undefined,
    query: string | undefined,
    page: number,
    limit: number,
  ): Promise<PaginatedKnowledgeResponse> {
    const skip = (page - 1) * limit;

    if (!type || type === 'all') {
      return this.getAllItems(tenantId, userId, scope, query, skip, limit);
    }

    if (isArtifactType(type)) {
      return this.getArtifactItems(tenantId, type, scope, query, skip, limit);
    }
    // ... rest unchanged
  }
```

Add a new private method `getAllItems` that runs parallel queries across all tables, merges results, sorts by date, and paginates:

```typescript
  private async getAllItems(
    tenantId: string,
    userId: string,
    scope: string | undefined,
    query: string | undefined,
    skip: number,
    take: number,
  ): Promise<PaginatedKnowledgeResponse> {
    // Query each type with a generous limit, merge client-side
    const [facts, decisions, tasks, conventions, artifacts] = await Promise.all([
      this.getFactItems(tenantId, userId, scope, query, 0, 100),
      this.getDecisionItems(tenantId, userId, scope, query, 0, 100),
      this.getTaskItems(tenantId, userId, scope, query, 0, 100),
      this.getConventionItems(tenantId, scope, query, 0, 100),
      this.getArtifactItems(tenantId, undefined, scope, query, 0, 100),
    ]);

    const allItems = [
      ...facts.items,
      ...decisions.items,
      ...tasks.items,
      ...conventions.items,
      ...artifacts.items,
    ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const total = allItems.length;
    const paged = allItems.slice(skip, skip + take);

    return { items: paged, total, page: Math.floor(skip / take) + 1, limit: take };
  }
```

Note: For the artifact query in `getAllItems`, pass `undefined` as `artifactType` so it fetches all artifact types. Update `getArtifactItems` to make the `artifactType` parameter optional — when undefined, don't filter by type.

- [ ] **Step 2: Make artifactType optional in getArtifactItems**

Update the `getArtifactItems` method signature:

```typescript
  private async getArtifactItems(
    tenantId: string, artifactType: string | undefined, scope: string | undefined, ...
  )
```

Only add `artifactType` to the where clause when it's defined:

```typescript
    const where: Record<string, unknown> = { tenantId };
    if (artifactType) where.artifactType = artifactType;
```

- [ ] **Step 3: Run typecheck**

Run: `cd /Users/mac/Documents/Projects/one_brain && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api typecheck`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add services/platform-api/src/modules/knowledge/knowledge.service.ts
git commit -m "feat(knowledge): support type=all query across all knowledge tables"
```

---

## Task 3: Session Usage in SessionDto

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Modify: `services/platform-api/src/modules/auth/auth.service.ts`

- [ ] **Step 1: Update SessionDtoSchema in contracts**

In `packages/contracts/src/index.ts`, add `usage` field to `SessionDtoSchema`:

```typescript
  usage: z.object({
    current: z.number(),
    limit: z.number().nullable(),
  }).nullable(),
```

- [ ] **Step 2: Update buildSession in auth service**

In `auth.service.ts`, in the `buildSession` method, add a usage query alongside the existing parallel queries:

```typescript
    const [user, tenant, subscription, usageRecord] = await Promise.all([
      // ... existing queries ...
      this.prisma.client.usageRecord.findFirst({
        where: {
          tenantId: sessionUser.tenantId,
          periodStart: { lte: new Date() },
          periodEnd: { gte: new Date() },
        },
        select: { operationCount: true },
      }),
    ]);
```

Add to the return value:

```typescript
      usage: {
        current: usageRecord?.operationCount ?? 0,
        limit: subscription ? null : 500, // free tier limit
      },
```

Also update the unauthenticated return to include `usage: null`.

- [ ] **Step 3: Run typecheck**

Run: `cd /Users/mac/Documents/Projects/one_brain && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm typecheck`
Expected: PASS (or fail only on pre-existing context-compiler issue)

- [ ] **Step 4: Commit**

```bash
git add packages/contracts/src/index.ts services/platform-api/src/modules/auth/auth.service.ts
git commit -m "feat(auth): add usage stats to session response for nav bar pill"
```

---

## Task 4: Account Delete Cancels Subscription

**Files:**
- Modify: `services/platform-api/src/modules/settings/settings.service.ts`
- Modify: `services/platform-api/src/modules/settings/settings.module.ts`

- [ ] **Step 1: Import BillingService in settings module**

In `settings.module.ts`, add `BillingModule` to imports (or import `BillingService` directly if it's exported):

```typescript
import { BillingModule } from '../billing/billing.module.js';
```

Add `BillingModule` to the `imports` array.

- [ ] **Step 2: Inject BillingService in settings service**

In `settings.service.ts`, add constructor injection:

```typescript
import { BillingService } from '../billing/billing.service.js';

constructor(
  private readonly prisma: PrismaService,
  private readonly billing: BillingService,
) {}
```

- [ ] **Step 3: Add subscription cancellation to deleteAccount**

In the `deleteAccount` method, after the transaction, call billing:

```typescript
  async deleteAccount(userId: string, tenantId: string) {
    await this.prisma.client.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { status: 'inactive' } });
      await tx.apiKey.updateMany({ where: { tenantId, revokedAt: null }, data: { revokedAt: new Date() } });
    });

    // Cancel Lemon Squeezy subscription (best-effort, don't fail account deletion)
    try {
      const subscription = await this.prisma.client.subscription.findUnique({ where: { tenantId } });
      if (subscription && subscription.status !== 'cancelled') {
        await this.prisma.client.subscription.update({
          where: { tenantId },
          data: { status: 'cancelled' },
        });
      }
    } catch (err) {
      console.error('[settings] subscription cancel failed:', (err as Error).message);
    }

    return { ok: true, status: 'deleted' };
  }
```

- [ ] **Step 4: Export BillingService from billing module**

In `services/platform-api/src/modules/billing/billing.module.ts`, add `BillingService` to `exports`:

```typescript
@Module({
  imports: [AuthModule],
  controllers: [BillingController],
  providers: [BillingService],
  exports: [BillingService],
})
```

- [ ] **Step 5: Run typecheck**

Run: `cd /Users/mac/Documents/Projects/one_brain && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api typecheck`
Expected: PASS

- [ ] **Step 6: Run tests**

Run: `cd /Users/mac/Documents/Projects/one_brain && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" pnpm --filter @one-brain/platform-api test`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add services/platform-api/src/modules/settings/ services/platform-api/src/modules/billing/billing.module.ts
git commit -m "feat(settings): cancel subscription on account deletion"
```
