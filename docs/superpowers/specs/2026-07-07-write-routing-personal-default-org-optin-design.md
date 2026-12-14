# Write Routing: Personal by Default, Explicit Opt-In Org Writes

Date: 2026-07-07
Status: Approved (design) — pending implementation plan

## Problem

Today every write and all auto-capture default their `tenantId` to `claims.tenant_id`
— the *active org* baked into the token — with an individual scope. Consequences:

- A user's private session captures physically land in the active org's tenant
  partition (individual-scoped, so private, but coupled to that org).
- Users who never join an org still have their content routed as if an org were the
  home base.
- With a user who admins multiple orgs, "the org" is ambiguous, and the current model
  hides it behind a single token-bound tenant.

Every user always has a personal workspace (`personal_tenant_id`); an org is optional.
So personal should be the home base, and writing to an org should be a deliberate,
validated, acknowledged action.

## Goals

1. Writes and auto-capture default to the **personal workspace, individual scope**.
2. A user may direct a specific write to an org **they are an owner/admin of**, from
   Claude or any MCP agent.
3. Multi-org writes are unambiguous and safe: the target org is always explicit and
   server-validated; nothing is inferred.
4. Org content is shared with all members, and that sharing is surfaced (acknowledged)
   before it happens.

## Non-goals

- Read/retrieval routing is unchanged. Context packets already cascade personal + org
  via `additionalTenantIds`, so personal-written content remains visible to the user.
- No data migration of existing rows (see Grandfathering).
- No "sticky active org" write state.

## Design

### 1. Default routing → personal

- The write-side default tenant flips from `claims.tenant_id` to
  `claims.personal_tenant_id`. If the caller supplies no explicit org target, the write
  goes to the personal workspace with `scope = { scopeType: 'individual', scopeId: sub }`.
- Auto-capture (`services/mcp-server/src/capture.ts`) always targets
  `claims.personal_tenant_id`, individual scope. It is **never** routed to an org — org
  contributions are only ever a deliberate user action.
- `claims.tenant_id` (active org) and `claims.personal_tenant_id` both remain in the
  token: `tenant_id` still designates which org's shared knowledge the user reads, and
  is a candidate org-write target; `personal_tenant_id` is the default write home.
- **Precondition:** `personal_tenant_id` is assumed always present (every account-creation
  path provisions an `isPersonal` workspace). If it is ever absent, a default write must
  **fail with a clear error** — it must never silently fall back to an org tenant. Planning
  should confirm the invariant at the token-mint sites and add the guard.

### 2. Explicit, validated, acknowledged org writes

Content-write tools accept an optional, dedicated field (not an overload of
`tenantId`/`scope`, so it cannot be triggered accidentally):

```
orgWrite?: { orgId: string; acknowledgeShared: true }
```

Applies to: `brain_upsert_fact`, `brain_record_decision`, `brain_record_task`,
`brain_ingest_text`, `brain_capture_event`, `brain_upsert_entity`, `brain_upsert_edge`.

When `orgWrite` is present, the server, in order:

1. **Live-resolves the user's role** for `orgId` from `user_tenant_membership`
   (by `claims.sub`). Owner/admin → allowed; otherwise → deny.
2. **Requires `acknowledgeShared === true`.** If absent/false, the write is rejected
   with a warning and no data is written:
   *"This will be visible to all N members of {org name}. Re-send with acknowledgeShared to proceed."*
3. On success, the write is **org-scoped** into that org's tenant, and the tool result
   echoes *"Shared with {org name} ({N} members)."* — never silent.

When `orgWrite` is **absent** → personal/individual write (§1).

If `orgWrite.orgId` does not resolve to exactly one org the user admins (unknown,
not-admin), the tool returns a **deny-and-list** result enumerating the orgs the user
may write to (id, name, member count) so the choice is always explicit.

### 3. Discovery tool

Add a read tool `brain_org_targets` returning the orgs the user is owner/admin of
(`{ orgId, name, memberCount }[]`). This lets an agent resolve an org *name* the user
spoke ("save to Acme") into an `orgId` before writing, and backs the deny-and-list.

### 4. Org tenant = shared-only invariant

Going forward, an org tenant holds **only** org-scoped (shared) content:

- `enforceWritePermission` rejects a *new* individual-scoped write whose tenant is an
  org tenant. Individual content belongs in the personal workspace.
- Personal-tenant writes are always individual scope.

**Grandfathering:** existing individual-scoped rows already sitting in org tenants are
left in place and remain protected by the ownership checks (`assertScopeAccess` and the
scoped delete filters). No migration.

### 5. Membership/role resolved live (not from the JWT)

`enforceWritePermission` becomes async and resolves membership + role for an org write
by querying `user_tenant_membership` for `(claims.sub, orgId)` rather than trusting
`claims.roles`. Personal writes need no lookup (always the owner's own workspace).

Benefit: revocation is immediate — a demoted admin can no longer write to the org even
with an unexpired token (today the token's snapshot role would still allow it).

### 6. Warning / human-in-the-loop

The protocol cannot force a human to approve, but the **deny-then-acknowledge** pattern
guarantees the warning is generated: an org write with no `acknowledgeShared` always
returns the "visible to all N members" message and writes nothing, so a well-behaved
agent must surface it before it can proceed. The success echo ("Shared with …") makes a
completed org write visible after the fact. This limitation is stated explicitly:
`acknowledgeShared` attests the agent relayed the warning; it is not proof of human
consent.

## Data model impact

None. No schema changes. `user_tenant_membership`, `tenant.isPersonal`, and the existing
`scope_type`/`scope_id` columns already carry everything needed.

## Affected components

- `packages/contracts` — add `orgWrite` to the write-tool input schemas; add
  `brain_org_targets` I/O schema.
- `services/mcp-server/src/helpers.ts` — `coerceIdentity` default tenant → personal;
  resolve `orgWrite` into the effective tenant/scope.
- `services/mcp-server/src/policy.ts` — `enforceWritePermission` becomes async,
  live-resolves org role, enforces the org-tenant-shared-only invariant, produces the
  deny-and-list + acknowledgment warning.
- `services/mcp-server/src/handlers-write.ts`, `handlers-graph.ts` — thread `orgWrite`,
  surface the shared-with echo / deny-and-list.
- `services/mcp-server/src/handlers-read.ts` (or a new handler) + `mcp-server.ts` —
  register `brain_org_targets`.
- `services/mcp-server/src/capture.ts` — target `personal_tenant_id`.
- `mcp-server.ts` advertised tool schemas — add `orgWrite` (kept in sync with the zod).

## Backward compatibility

- **Behavior change:** callers that previously relied on the default landing in the
  active org now write to personal. This is intentional and acceptable pre-GA. Explicit
  org writes reproduce the old behavior with the new safeguards.
- Reads are unaffected.

## Testing

- Default write with no `orgWrite` → personal tenant, individual scope.
- Auto-capture flush → personal tenant, individual scope; never an org tenant.
- Org write as admin with `acknowledgeShared: true` → org-scoped row in that org; echo
  includes member count.
- Org write without `acknowledgeShared` → rejected, no row, warning returned.
- Org write to an org the user is only a *member* of → denied (live role lookup), even
  if the JWT `roles` claim says admin (simulate stale token).
- Org write with unknown/absent `orgId` → deny-and-list enumerates admin orgs.
- New individual-scoped write into an org tenant → rejected (shared-only invariant).
- `brain_org_targets` returns only owner/admin orgs with correct member counts.

## Open questions / risks

- `enforceWritePermission` going async ripples to its call sites; all are already in
  async handlers, so the change is mechanical but must be complete (no sync call left).
- `brain_capture_event`/graph writes (`entity`/`edge`) adopt the same targeting; confirm
  during planning that their existing callers pass through cleanly.
