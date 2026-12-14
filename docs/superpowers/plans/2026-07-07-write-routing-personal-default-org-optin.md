# Write Routing (Personal Default, Opt-In Org Writes) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route all MCP agent writes and auto-capture to the user's personal workspace by default, and let a user deliberately direct a write to an org they own/admin — validated live, acknowledged as shared, unambiguous across multiple orgs.

**Architecture:** A single async `resolveWriteTarget(input, claims)` in the MCP server decides the target tenant + scope for every content write: personal/individual by default, or an org tenant (org scope) only when the caller passes an explicit `orgWrite: { orgId, acknowledgeShared }` that resolves — via a live DB membership/role lookup — to exactly one org the user owns/admins. Missing acknowledgement returns a shared-visibility warning; an unresolved org returns the list of writable orgs. Read routing is untouched.

**Tech Stack:** TypeScript (ESM, NodeNext), Zod contracts, Prisma (PostgreSQL/pgvector), Vitest, pnpm workspace. MCP server at `services/mcp-server`.

## Global Constraints

- Minimal comments — only WHY-non-obvious; no narration. (repo convention)
- No `Co-Authored-By` trailer in commits. (repo convention)
- Scope of this plan is the **MCP agent write path only**. The platform-api web UI (`services/platform-api`) has explicit scope pickers and is out of scope.
- Reads/retrieval are **unchanged**. Do not alter `coerceIdentity`'s default tenant (reads depend on it defaulting to `claims.tenant_id`).
- Tests run with `DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain"` and `JWT_SECRET="dev-secret"`; run a package's tests with `../../node_modules/.bin/vitest run` from that package dir. Postgres + Redis are already running.
- Prisma models: `userTenantMembership` (`userId`, `tenantId`, `role`, `@@unique([userId, tenantId])`), `tenant` (`name`, `isPersonal`). Roles: `owner`/`admin`/`member`.
- `Claims` fields available: `sub`, `tenant_id`, `personal_tenant_id?`, `roles`, `scopes`, `client_id?`.

## File Structure

- `packages/contracts/src/schemas-mcp-writes.ts` — add `OrgWriteSchema`, thread `orgWrite` onto the write input schemas, add `brain_org_targets` to `McpToolNameSchema`.
- `packages/contracts/src/schemas-mcp.ts` — add `OrgTargetsOutputSchema`.
- `services/mcp-server/src/policy.ts` — add `listAdminOrgs`, `resolveWriteTarget`, `writeTargetGuidance`, `WriteTarget`/`OrgTarget` types. This is the routing/authorization core.
- `services/mcp-server/src/handlers-write.ts` — fact/decision/task/ingest_text/capture_event route via `resolveWriteTarget`.
- `services/mcp-server/src/handlers-graph.ts` — entity/edge route via `resolveWriteTarget`.
- `services/mcp-server/src/handlers-read.ts` — add `brain_org_targets` handler.
- `services/mcp-server/src/types.ts` — add `brain_org_targets` to `TOOL_TO_SCOPE` (`brain.read`).
- `services/mcp-server/src/mcp-server.ts` — advertise `orgWrite` on the write tools; register the `brain_org_targets` definition.
- `services/mcp-server/src/capture.ts` — target `personal_tenant_id`.

---

### Task 1: Contracts — `orgWrite` field + `brain_org_targets` name

**Files:**
- Modify: `packages/contracts/src/schemas-mcp-writes.ts`
- Modify: `packages/contracts/src/schemas-mcp.ts`
- Test: `packages/contracts/src/index.test.ts`

**Interfaces:**
- Produces: `OrgWriteSchema` (`z.object({ orgId: z.string(), acknowledgeShared: z.boolean().optional() }).optional()`); each of `FactWriteSchema`, `DecisionWriteSchema`, `TaskWriteSchema`, `IngestTextInputSchema`, `CaptureEventInputSchema` gains an optional `orgWrite`; `OrgTargetsOutputSchema` = `{ orgs: { orgId, name, memberCount }[] }`.
- NOTE: `McpToolNameSchema` gains `"brain_org_targets"` in **Task 7**, not here — adding it before `TOOL_TO_SCOPE` gets its matching entry (Task 7) would break mcp-server's exhaustive `Record<McpToolName, string>` typecheck.

- [ ] **Step 1: Write the failing test**

Add to `packages/contracts/src/index.test.ts`:
```ts
import { FactWriteSchema, OrgTargetsOutputSchema } from "./index.js";

it("FactWriteSchema accepts an optional orgWrite with acknowledgeShared", () => {
  const parsed = FactWriteSchema.parse({
    id: "f1", tenantId: "t1", key: "k", valueJson: { value: "v" },
    orgWrite: { orgId: "org1", acknowledgeShared: true },
  });
  expect(parsed.orgWrite).toEqual({ orgId: "org1", acknowledgeShared: true });
});

it("FactWriteSchema omits orgWrite when not provided", () => {
  const parsed = FactWriteSchema.parse({ id: "f1", tenantId: "t1", key: "k", valueJson: { value: "v" } });
  expect(parsed.orgWrite).toBeUndefined();
});

it("OrgTargetsOutputSchema validates a target list", () => {
  const parsed = OrgTargetsOutputSchema.parse({ orgs: [{ orgId: "o1", name: "Acme", memberCount: 3 }] });
  expect(parsed.orgs[0].memberCount).toBe(3);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/contracts && ../../node_modules/.bin/vitest run`
Expected: FAIL — `OrgTargetsOutputSchema` is not exported / `orgWrite` unknown / enum missing `brain_org_targets`.

- [ ] **Step 3: Implement the schema changes**

In `packages/contracts/src/schemas-mcp-writes.ts`, near the top of the write schemas add:
```ts
export const OrgWriteSchema = z
  .object({ orgId: z.string(), acknowledgeShared: z.boolean().optional() })
  .optional();
```
Add `orgWrite: OrgWriteSchema,` as a field to `FactWriteSchema`, `DecisionWriteSchema`, `TaskWriteSchema`, and `IngestTextInputSchema`. Add the same field to `CaptureEventInputSchema` in `schemas-mcp.ts`. (Do **not** touch `McpToolNameSchema` here — that happens in Task 7.)

In `packages/contracts/src/schemas-mcp.ts` add:
```ts
export const OrgTargetsOutputSchema = z.object({
  orgs: z.array(z.object({ orgId: z.string(), name: z.string(), memberCount: z.number().int() })),
});
```
Ensure both new exports are re-exported from `packages/contracts/src/index.ts` if it uses an explicit re-export list (follow the existing pattern in that file).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/contracts && ../../node_modules/.bin/vitest run`
Expected: PASS (all contracts tests green).

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src
git commit -m "feat(contracts): add orgWrite field and brain_org_targets tool name"
```

---

### Task 2: Routing core — `resolveWriteTarget` in policy.ts

**Files:**
- Modify: `services/mcp-server/src/policy.ts`
- Test: `services/mcp-server/src/write-target.test.ts` (create)

**Interfaces:**
- Consumes: `prisma` from `@one-brain/ingest-service`; `Claims` from `@one-brain/contracts`; `McpToolError` from `./types.js`.
- Produces:
  - `type OrgTarget = { orgId: string; name: string; memberCount: number }`
  - `type WriteTarget = { kind: "ok"; tenantId: string; scope: { scopeType: "individual" | "org"; scopeId: string; projectId?: string }; sharedWith?: OrgTarget } | { kind: "needs_ack"; org: OrgTarget } | { kind: "deny_list"; orgs: OrgTarget[] }`
  - `async listAdminOrgs(userId: string): Promise<OrgTarget[]>`
  - `async resolveWriteTarget(input: { scope?: { projectId?: string }; orgWrite?: { orgId: string; acknowledgeShared?: boolean } }, claims: Claims): Promise<WriteTarget>`
  - `writeTargetGuidance(t: Exclude<WriteTarget, { kind: "ok" }>): Record<string, unknown>`

- [ ] **Step 1: Write the failing test**

Create `services/mcp-server/src/write-target.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import type { Claims } from "@one-brain/contracts";
import { resolveWriteTarget } from "./policy.js";

const personalTid = `ptid_${randomUUID()}`;
const orgTid = `org_${randomUUID()}`;
const memberOrgTid = `org_${randomUUID()}`;
const userId = `user_${randomUUID()}`;

const claims: Claims = {
  sub: userId, tenant_id: orgTid, personal_tenant_id: personalTid,
  roles: ["member"], scopes: ["brain.read", "brain.write"],
} as Claims;

beforeEach(async () => {
  for (const [id, isPersonal, name] of [[personalTid, true, "Me"], [orgTid, false, "Acme"], [memberOrgTid, false, "Globex"]] as const) {
    await prisma.tenant.upsert({ where: { id }, update: {}, create: { id, name, isPersonal } });
  }
  await prisma.userTenantMembership.upsert({ where: { userId_tenantId: { userId, tenantId: personalTid } }, update: { role: "owner" }, create: { userId, tenantId: personalTid, role: "owner" } });
  await prisma.userTenantMembership.upsert({ where: { userId_tenantId: { userId, tenantId: orgTid } }, update: { role: "admin" }, create: { userId, tenantId: orgTid, role: "admin" } });
  await prisma.userTenantMembership.upsert({ where: { userId_tenantId: { userId, tenantId: memberOrgTid } }, update: { role: "member" }, create: { userId, tenantId: memberOrgTid, role: "member" } });
});

afterEach(async () => {
  await prisma.userTenantMembership.deleteMany({ where: { userId } });
  await prisma.tenant.deleteMany({ where: { id: { in: [personalTid, orgTid, memberOrgTid] } } });
});

describe("resolveWriteTarget", () => {
  it("defaults to personal workspace, individual scope", async () => {
    const t = await resolveWriteTarget({}, claims);
    expect(t).toMatchObject({ kind: "ok", tenantId: personalTid, scope: { scopeType: "individual", scopeId: userId } });
  });

  it("routes an acknowledged org write as an admin to org scope with member count", async () => {
    const t = await resolveWriteTarget({ orgWrite: { orgId: orgTid, acknowledgeShared: true } }, claims);
    expect(t).toMatchObject({ kind: "ok", tenantId: orgTid, scope: { scopeType: "org", scopeId: orgTid }, sharedWith: { orgId: orgTid, name: "Acme", memberCount: 1 } });
  });

  it("requires acknowledgement when omitted", async () => {
    const t = await resolveWriteTarget({ orgWrite: { orgId: orgTid } }, claims);
    expect(t).toMatchObject({ kind: "needs_ack", org: { orgId: orgTid, name: "Acme" } });
  });

  it("denies + lists when the user is only a member of the target org", async () => {
    const t = await resolveWriteTarget({ orgWrite: { orgId: memberOrgTid, acknowledgeShared: true } }, claims);
    expect(t.kind).toBe("deny_list");
    if (t.kind === "deny_list") {
      expect(t.orgs.map((o) => o.orgId)).toContain(orgTid);
      expect(t.orgs.map((o) => o.orgId)).not.toContain(memberOrgTid);
    }
  });

  it("denies + lists when orgId is unknown", async () => {
    const t = await resolveWriteTarget({ orgWrite: { orgId: "nope", acknowledgeShared: true } }, claims);
    expect(t.kind).toBe("deny_list");
  });

  it("throws when there is no personal workspace and no orgWrite", async () => {
    await expect(resolveWriteTarget({}, { ...claims, personal_tenant_id: undefined } as Claims)).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-target.test.ts`
Expected: FAIL — `resolveWriteTarget` is not exported.

- [ ] **Step 3: Implement in `services/mcp-server/src/policy.ts`**

Add near the top (after existing imports — `prisma` is exported from `@one-brain/ingest-service`, as `handlers-graph.ts` already imports it):
```ts
import { prisma } from "@one-brain/ingest-service";

export type OrgTarget = { orgId: string; name: string; memberCount: number };

export type WriteTarget =
  | { kind: "ok"; tenantId: string; scope: { scopeType: "individual" | "org"; scopeId: string; projectId?: string }; sharedWith?: OrgTarget }
  | { kind: "needs_ack"; org: OrgTarget }
  | { kind: "deny_list"; orgs: OrgTarget[] };

export async function listAdminOrgs(userId: string): Promise<OrgTarget[]> {
  const memberships = await prisma.userTenantMembership.findMany({
    where: { userId, role: { in: ["owner", "admin"] }, tenant: { isPersonal: false } },
    select: { tenantId: true, tenant: { select: { name: true } } },
  });
  if (memberships.length === 0) return [];
  const ids = memberships.map((m) => m.tenantId);
  const counts = await prisma.userTenantMembership.groupBy({
    by: ["tenantId"],
    where: { tenantId: { in: ids } },
    _count: { userId: true },
  });
  const countById = new Map(counts.map((c) => [c.tenantId, c._count.userId]));
  return memberships.map((m) => ({ orgId: m.tenantId, name: m.tenant.name, memberCount: countById.get(m.tenantId) ?? 1 }));
}

export async function resolveWriteTarget(
  input: { scope?: { projectId?: string }; orgWrite?: { orgId: string; acknowledgeShared?: boolean } },
  claims: Claims,
): Promise<WriteTarget> {
  const projectId = input.scope?.projectId;
  if (!input.orgWrite) {
    if (!claims.personal_tenant_id) {
      throw new McpToolError("TENANT_MISMATCH", "This account has no personal workspace to write to");
    }
    return {
      kind: "ok",
      tenantId: claims.personal_tenant_id,
      scope: { scopeType: "individual", scopeId: claims.sub, ...(projectId ? { projectId } : {}) },
    };
  }
  const orgs = await listAdminOrgs(claims.sub);
  const match = orgs.find((o) => o.orgId === input.orgWrite!.orgId);
  if (!match) return { kind: "deny_list", orgs };
  if (input.orgWrite.acknowledgeShared !== true) return { kind: "needs_ack", org: match };
  return {
    kind: "ok",
    tenantId: match.orgId,
    scope: { scopeType: "org", scopeId: match.orgId, ...(projectId ? { projectId } : {}) },
    sharedWith: match,
  };
}

export function writeTargetGuidance(t: Exclude<WriteTarget, { kind: "ok" }>): Record<string, unknown> {
  if (t.kind === "needs_ack") {
    return {
      ok: false,
      needsAcknowledgement: true,
      orgId: t.org.orgId,
      message: `This will be visible to all ${t.org.memberCount} member(s) of ${t.org.name}. Re-send with orgWrite.acknowledgeShared = true to proceed.`,
    };
  }
  return {
    ok: false,
    chooseOrg: true,
    message: "Set orgWrite.orgId to one of the orgs you can write to.",
    orgs: t.orgs,
  };
}
```
`Claims` is already imported in `policy.ts` (used by `enforceTenantAndPolicy`). Confirm; if not, add `import type { Claims } from "@one-brain/contracts";`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-target.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/policy.ts services/mcp-server/src/write-target.test.ts
git commit -m "feat(mcp): resolveWriteTarget — personal default, live-validated org routing"
```

---

### Task 3: Route fact/decision/task writes

**Files:**
- Modify: `services/mcp-server/src/handlers-write.ts`
- Modify: `services/mcp-server/src/mcp-server.ts` (advertise `orgWrite` on these tools)
- Test: `services/mcp-server/src/write-routing.test.ts` (create)

**Interfaces:**
- Consumes: `resolveWriteTarget`, `writeTargetGuidance` from `./policy.js`.
- Produces: `brain_upsert_fact`/`brain_record_decision`/`brain_record_task` now return `{ ok: false, ... }` guidance or `{ ok: true, id, sharedWith? }`.

- [ ] **Step 1: Write the failing test**

Create `services/mcp-server/src/write-routing.test.ts` (reuse the membership/tenant seeding pattern from Task 2; helper `call` = the dispatch helper used in `index.test.ts` — import it the same way `index.test.ts` does):
```ts
// seeding identical to write-target.test.ts (personalTid owner, orgTid admin)
it("brain_upsert_fact with no orgWrite writes to the personal tenant, individual scope", async () => {
  const id = `f_${randomUUID()}`;
  const res = await call({ tool: "brain_upsert_fact", input: { id, tenantId: orgTid, key: "k", valueJson: { value: "v" } } }, claims);
  expect(res).toMatchObject({ ok: true, id });
  const row = await prisma.fact.findFirst({ where: { id }, select: { tenantId: true, scopeType: true, scopeId: true } });
  expect(row).toMatchObject({ tenantId: personalTid, scopeType: "individual", scopeId: userId });
});

it("acknowledged org write lands in the org tenant with org scope + echoes sharedWith", async () => {
  const id = `f_${randomUUID()}`;
  const res = await call({ tool: "brain_upsert_fact", input: { id, tenantId: personalTid, key: "k", valueJson: { value: "v" }, orgWrite: { orgId: orgTid, acknowledgeShared: true } } }, claims);
  expect(res).toMatchObject({ ok: true, id });
  expect(String((res as { sharedWith?: string }).sharedWith)).toContain("Acme");
  const row = await prisma.fact.findFirst({ where: { id }, select: { tenantId: true, scopeType: true } });
  expect(row).toMatchObject({ tenantId: orgTid, scopeType: "org" });
});

it("org write without acknowledgement writes nothing and warns", async () => {
  const id = `f_${randomUUID()}`;
  const res = await call({ tool: "brain_upsert_fact", input: { id, tenantId: personalTid, key: "k", valueJson: { value: "v" }, orgWrite: { orgId: orgTid } } }, claims);
  expect(res).toMatchObject({ ok: false, needsAcknowledgement: true });
  const row = await prisma.fact.findFirst({ where: { id } });
  expect(row).toBeNull();
});

it("org write to a non-admin org denies and lists writable orgs", async () => {
  const id = `f_${randomUUID()}`;
  const res = await call({ tool: "brain_upsert_fact", input: { id, tenantId: personalTid, key: "k", valueJson: { value: "v" }, orgWrite: { orgId: memberOrgTid, acknowledgeShared: true } } }, claims);
  expect(res).toMatchObject({ ok: false, chooseOrg: true });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: FAIL — default still writes to `orgTid` (or `sharedWith` absent).

- [ ] **Step 3: Implement in `handlers-write.ts`**

Add to imports: `import { enforceWritePermission } from "./policy.js";` becomes `import { resolveWriteTarget, writeTargetGuidance } from "./policy.js";` (drop `enforceWritePermission` here if no longer used in this file — verify; `brain_setup_capture` may still use it, keep the import if so). Rewrite the three handlers:
```ts
"brain_upsert_fact": async (input) => {
  const safeInput = FactWriteSchema.parse(coerceScope(input, claims.sub));
  const target = await resolveWriteTarget(safeInput, claims);
  if (target.kind !== "ok") return writeTargetGuidance(target);
  await upsertFact({ ...safeInput, tenantId: target.tenantId, scope: target.scope, storedBy: claims.sub, agentId: claims.client_id ?? undefined });
  return { ok: true, id: safeInput.id, ...(target.sharedWith ? { sharedWith: `${target.sharedWith.name} (${target.sharedWith.memberCount} members)` } : {}) };
},
"brain_record_decision": async (input) => {
  const safeInput = DecisionWriteSchema.parse(coerceScope(input, claims.sub));
  const target = await resolveWriteTarget(safeInput, claims);
  if (target.kind !== "ok") return writeTargetGuidance(target);
  await upsertDecision({ ...safeInput, tenantId: target.tenantId, scope: target.scope, storedBy: safeInput.storedBy ?? claims.sub });
  return { ok: true, id: safeInput.id, ...(target.sharedWith ? { sharedWith: `${target.sharedWith.name} (${target.sharedWith.memberCount} members)` } : {}) };
},
"brain_record_task": async (input) => {
  const safeInput = TaskWriteSchema.parse(coerceScope(input, claims.sub));
  const target = await resolveWriteTarget(safeInput, claims);
  if (target.kind !== "ok") return writeTargetGuidance(target);
  await upsertTask({ ...safeInput, tenantId: target.tenantId, scope: target.scope, storedBy: safeInput.storedBy ?? claims.sub });
  const response: Record<string, unknown> = { ok: true, id: safeInput.id, ...(target.sharedWith ? { sharedWith: `${target.sharedWith.name} (${target.sharedWith.memberCount} members)` } : {}) };
  // ... keep the existing status === "done" handoff-check block below, using target.tenantId in place of safeInput.tenantId ...
  return response;
},
```
For the `brain_record_task` handoff-check block that follows, replace `safeInput.tenantId` with `target.tenantId` in its `prisma.fact.findFirst` where-clause so it inspects the tenant the task actually landed in.

In `mcp-server.ts`, add to each of the `brain_upsert_fact`, `brain_record_decision`, `brain_record_task` advertised `inputSchema.properties`:
```ts
orgWrite: { type: "object", properties: { orgId: { type: "string" }, acknowledgeShared: { type: "boolean" } }, required: ["orgId"], additionalProperties: false },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: PASS (4 tests). Then run the full suite to catch regressions in `security.test.ts` (some tests asserted facts landed in the org tenant by default — update those to pass `orgWrite: { orgId, acknowledgeShared: true }` where they intend an org write, or assert the personal tenant otherwise). Run: `../../node_modules/.bin/vitest run` and fix any test that encoded the old default.

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/handlers-write.ts services/mcp-server/src/mcp-server.ts services/mcp-server/src/write-routing.test.ts
git commit -m "feat(mcp): route fact/decision/task writes personal-by-default with opt-in org"
```

---

### Task 4: Route ingest_text and capture_event

**Files:**
- Modify: `services/mcp-server/src/handlers-write.ts`
- Modify: `services/mcp-server/src/mcp-server.ts` (advertise `orgWrite` on these two)
- Test: add to `services/mcp-server/src/write-routing.test.ts`

**Interfaces:**
- Consumes: `resolveWriteTarget`, `writeTargetGuidance`.

- [ ] **Step 1: Write the failing test**

Add:
```ts
it("brain_ingest_text with no orgWrite extracts into the personal tenant", async () => {
  const res = await call({ tool: "brain_ingest_text", input: { tenantId: orgTid, actorId: userId, content: "We decided to use Postgres. Ship the API by Friday.", format: "plaintext" } }, claims);
  expect((res as { ok?: boolean }).ok).not.toBe(false);
  const facts = await prisma.fact.findMany({ where: { tenantId: personalTid, scopeId: userId } });
  expect(facts.length).toBeGreaterThanOrEqual(0); // extraction is best-effort; assert nothing landed in org
  const orgFacts = await prisma.fact.findMany({ where: { tenantId: orgTid } });
  expect(orgFacts.length).toBe(0);
});

it("brain_ingest_text org write without ack warns and writes nothing", async () => {
  const res = await call({ tool: "brain_ingest_text", input: { tenantId: personalTid, actorId: userId, content: "x", format: "plaintext", orgWrite: { orgId: orgTid } } }, claims);
  expect(res).toMatchObject({ ok: false, needsAcknowledgement: true });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: FAIL — ingest still targets `orgTid`.

- [ ] **Step 3: Implement**

In the `brain_ingest_text` handler, after `const safeInput = IngestTextInputSchema.parse(coerceScope(input, claims.sub));`, replace the `enforceWritePermission(...)` line with:
```ts
const target = await resolveWriteTarget(safeInput, claims);
if (target.kind !== "ok") return writeTargetGuidance(target);
```
Then everywhere the handler builds fact/decision/task/entity writes from the extraction, set `tenantId: target.tenantId` and `scope: target.scope` (replace uses of `safeInput.tenantId`/`safeInput.scope` for the persisted rows). Add `...(target.sharedWith ? { sharedWith: ... } : {})` to the success response.

In `brain_capture_event`, after parse, replace `enforceWritePermission(...)` with the same `target` block, and use `target.tenantId`/`target.scope` when calling `appendEventLog`.

In `mcp-server.ts`, add the same `orgWrite` advertised property (from Task 3 Step 3) to the `brain_ingest_text` and `brain_capture_event` definitions.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/handlers-write.ts services/mcp-server/src/mcp-server.ts services/mcp-server/src/write-routing.test.ts
git commit -m "feat(mcp): route ingest_text and capture_event personal-by-default with opt-in org"
```

---

### Task 5: Route graph writes (entity/edge)

**Files:**
- Modify: `services/mcp-server/src/handlers-graph.ts`
- Modify: `services/mcp-server/src/mcp-server.ts`
- Test: add to `services/mcp-server/src/write-routing.test.ts`

**Interfaces:**
- Consumes: `resolveWriteTarget`, `writeTargetGuidance`.

- [ ] **Step 1: Write the failing test**

```ts
it("brain_upsert_entity with no orgWrite writes to the personal tenant", async () => {
  const id = `e_${randomUUID()}`;
  const res = await call({ tool: "brain_upsert_entity", input: { tenantId: orgTid, id, entityType: "file", name: "x.ts" } }, claims);
  expect(res).toMatchObject({ ok: true, id });
  const row = await prisma.entity.findFirst({ where: { id }, select: { tenantId: true } });
  expect(row?.tenantId).toBe(personalTid);
});

it("brain_upsert_edge org write without ack warns", async () => {
  const res = await call({ tool: "brain_upsert_edge", input: { tenantId: personalTid, fromId: "a", fromType: "file", toId: "b", toType: "file", edgeKind: "imports", orgWrite: { orgId: orgTid } } }, claims);
  expect(res).toMatchObject({ ok: false, needsAcknowledgement: true });
});
```
Add `orgWrite: OrgWriteSchema` to the inline zod schemas in both graph handlers (they build their own `z.object` — add the field there since they don't use the contract schema).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: FAIL — entity lands in `orgTid`.

- [ ] **Step 3: Implement**

In `handlers-graph.ts`, import `resolveWriteTarget, writeTargetGuidance` from `./policy.js` (replace the `enforceWritePermission` import). Add `orgWrite: OrgWriteSchema` (import `OrgWriteSchema` from `@one-brain/contracts`) to each handler's inline `z.object({...})`. In both `brain_upsert_entity` and `brain_upsert_edge`, after `const safe = schema.parse(...)`, replace the `enforceWritePermission(...)` call with:
```ts
const target = await resolveWriteTarget(safe, claims);
if (target.kind !== "ok") return writeTargetGuidance(target);
```
and use `target.tenantId` in place of `safe.tenantId` for `ensureTenant`, the `updateMany`/`create` where/data, and the vector/edge writes. Add `...(target.sharedWith ? { sharedWith: ... } : {})` to each success return. Advertise `orgWrite` on both tools in `mcp-server.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/handlers-graph.ts services/mcp-server/src/mcp-server.ts services/mcp-server/src/write-routing.test.ts
git commit -m "feat(mcp): route graph writes personal-by-default with opt-in org"
```

---

### Task 6: Auto-capture targets the personal workspace

**Files:**
- Modify: `services/mcp-server/src/capture.ts`
- Test: `services/mcp-server/src/capture.test.ts` (create, or extend an existing capture test if present)

**Interfaces:** none new.

- [ ] **Step 1: Write the failing test**

Create `services/mcp-server/src/capture.test.ts` that drives a session-capture flush and asserts the ingest call targets `personal_tenant_id`. If flushing is not directly exported, assert the simpler invariant on the code path used: mock/spy the `dispatchToolCall` boundary the flush uses, or (integration) run the flush with claims where `tenant_id !== personal_tenant_id` and assert no rows are created under `tenant_id`. Minimum viable test:
```ts
it("capture flush ingests under personal_tenant_id, never the active org tenant", async () => {
  // Arrange claims with distinct personal + org tenants, drive enough distinct-tool
  // pairs to pass the CAPTURE_MIN_DISTINCT_TOOLS gate, trigger the flush, then:
  const orgRows = await prisma.eventLog.findMany({ where: { tenantId: orgTid, eventType: { startsWith: "fact" } } });
  expect(orgRows.length).toBe(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/capture.test.ts`
Expected: FAIL — flush still targets `claims.tenant_id`.

- [ ] **Step 3: Implement**

In `capture.ts`, in the `dispatchToolCall({ tool: "brain_ingest_text", input: { ... } })` call, change `tenantId: claims.tenant_id` to `tenantId: claims.personal_tenant_id`, and change the scope to `scope: { scopeType: "individual", scopeId: claims.sub, projectId: claims.sub }` (already individual — keep). Guard the flush: at the top of the flush function, `if (!claims.personal_tenant_id) return;` so background capture never falls back to an org tenant.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/capture.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/mcp-server/src/capture.ts services/mcp-server/src/capture.test.ts
git commit -m "feat(mcp): auto-capture writes to the personal workspace, never an org"
```

---

### Task 7: `brain_org_targets` discovery tool

**Files:**
- Modify: `packages/contracts/src/schemas-mcp-writes.ts` (add the enum value here — paired with `TOOL_TO_SCOPE` so both land together)
- Modify: `services/mcp-server/src/handlers-read.ts`
- Modify: `services/mcp-server/src/types.ts`
- Modify: `services/mcp-server/src/mcp-server.ts`
- Test: add to `services/mcp-server/src/write-routing.test.ts`

**Interfaces:**
- Consumes: `listAdminOrgs` from `./policy.js`; `OrgTargetsOutputSchema` from `@one-brain/contracts`.
- Produces: tool `brain_org_targets` → `{ orgs: { orgId, name, memberCount }[] }`; `McpToolNameSchema` now includes `"brain_org_targets"`.

- [ ] **Step 1: Write the failing test**

```ts
it("brain_org_targets returns only owner/admin orgs with member counts", async () => {
  const res = await call({ tool: "brain_org_targets", input: { tenantId: personalTid } }, claims) as { orgs: Array<{ orgId: string; name: string; memberCount: number }> };
  const ids = res.orgs.map((o) => o.orgId);
  expect(ids).toContain(orgTid);       // admin
  expect(ids).not.toContain(memberOrgTid); // member-only
  expect(ids).not.toContain(personalTid);  // personal excluded
  expect(res.orgs.find((o) => o.orgId === orgTid)?.memberCount).toBe(1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: FAIL — unknown tool `brain_org_targets`.

- [ ] **Step 3: Implement**

In `packages/contracts/src/schemas-mcp-writes.ts`, add `"brain_org_targets",` to the `McpToolNameSchema` enum array (`schemas-mcp-writes.ts:196`).

In `types.ts`, add to `TOOL_TO_SCOPE`: `"brain_org_targets": "brain.read",` (this keeps the exhaustive `Record<McpToolName, string>` complete — it must be added in the same task as the enum value).

In `handlers-read.ts`, import `listAdminOrgs` from `./policy.js` and `OrgTargetsOutputSchema` from `@one-brain/contracts`; add a handler in `buildReadHandlers`:
```ts
"brain_org_targets": async () => {
  const orgs = await listAdminOrgs(claims.sub);
  return OrgTargetsOutputSchema.parse({ orgs });
},
```

In `mcp-server.ts`, add a tool definition alongside the other reads:
```ts
{
  name: "brain_org_targets",
  description: "List the orgs you can write to (you are owner/admin), with member counts. Use to resolve an org name to an orgId before an org write.",
  annotations: READ_ONLY,
  inputSchema: { type: "object", properties: { tenantId: { type: "string" }, actorId: { type: "string" } }, additionalProperties: true },
},
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/mcp-server && DATABASE_URL="..." JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run src/write-routing.test.ts`
Expected: PASS. Then run `../../node_modules/.bin/vitest run` (full mcp-server suite) — if a test asserts advertised tool names equal the `McpToolNameSchema` options, it now includes `brain_org_targets` on both sides.

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src services/mcp-server/src/handlers-read.ts services/mcp-server/src/types.ts services/mcp-server/src/mcp-server.ts services/mcp-server/src/write-routing.test.ts
git commit -m "feat(mcp): add brain_org_targets discovery tool"
```

---

### Task 8: Full verification + cleanup

**Files:** none new (verification).

- [ ] **Step 1: Typecheck the changed packages**

Run from repo root:
```bash
./node_modules/.bin/tsc --noEmit -p packages/contracts/tsconfig.json
./node_modules/.bin/tsc --noEmit -p services/mcp-server/tsconfig.json
```
Expected: no output (clean). Fix any signature mismatch.

- [ ] **Step 2: Remove dead code**

If `enforceWritePermission` is now unused (all callers moved to `resolveWriteTarget`), delete it from `policy.ts`; if `brain_setup_capture` still uses it, leave it. Grep to confirm: `grep -rn "enforceWritePermission" services/mcp-server/src | grep -v policy.ts`.

- [ ] **Step 3: Run the full mcp-server + contracts suites**

```bash
cd packages/contracts && ../../node_modules/.bin/vitest run
cd ../../services/mcp-server && DATABASE_URL="postgresql://one_brain:one_brain@localhost:55432/one_brain" JWT_SECRET="dev-secret" ../../node_modules/.bin/vitest run
```
Expected: all green.

- [ ] **Step 4: Commit any cleanup**

```bash
git add -A
git commit -m "chore(mcp): remove dead write-permission path after routing refactor"
```

---

## Notes for the implementer

- **Guidance results are normal tool results, not errors.** `dispatchToolCall` wraps handler output in `McpToolResponseSchema.parse({ tool, output })` where `output` is passthrough, so returning `{ ok: false, needsAcknowledgement, ... }` or `{ ok: false, chooseOrg, orgs }` is valid and reaches the agent intact. Do not throw for these.
- **Only `orgWrite` decides routing** — ignore the client-supplied `tenantId`/`scope` for the *target*; `resolveWriteTarget` sets both. `coerceScope` still runs first (it pins an individual `scopeId` to `claims.sub` as defense-in-depth) but its output tenant/scope is overridden by the target.
- **The org-tenant-shared-only invariant is automatic:** personal → individual, org → org; there is no code path that writes an individual scope into an org tenant. Existing such rows are grandfathered and remain protected by the platform-api ownership checks.
