import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { drainVectorOutbox, upsertFactForPrincipal } from "@one-brain/continuity-writes";
import { eventResourceAclSql, eventResourceAclWhere } from "@one-brain/db";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";
import { TOOL_DEFINITIONS } from "./mcp-server.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("possible duplicate visibility", () => {
  it("shows both citations in resume and handoff only to readers of both facts", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `duplicate-acl-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const memberId = `member-${suffix}`;
    const privateIds = [`private-a-${suffix}`, `private-b-${suffix}`];
    const orgIds = [`org-a-${suffix}`, `org-b-${suffix}`];
    const valueJson = { value: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango" };
    const owner = { kind: "user" as const, userId: ownerId };
    const claims = (sub: string) => ({ sub, tenant_id: tenantId,
      roles: [sub === ownerId ? "owner" : "member"], scopes: ["brain.read", "brain.write"],
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, jti: randomUUID() });
    const read = async (tool: "brain_resume_state" | "brain_handoff_state", sub: string,
      scope: { scopeType: "individual" | "org"; scopeId: string }) =>
      (await dispatchToolCall({ tool, input: { tenantId, scope } }, undefined,
        { claims: claims(sub) })).output as { possibleDuplicates: Array<{
          factCitation: string; candidateCitation: string }> };

    await prisma.tenant.create({ data: { id: tenantId, name: "Possible duplicate ACL fixture" } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` }, { id: memberId, email: `${memberId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" }, { userId: memberId, tenantId, role: "member" }
    ] });
    try {
      for (const [scope, ids] of [
        [{ scopeType: "individual" as const, scopeId: ownerId }, privateIds],
        [{ scopeType: "org" as const, scopeId: tenantId }, orgIds]
      ] as const) {
        await upsertFactForPrincipal({ id: ids[0], tenantId, key: `support.first.${scope.scopeType}`,
          valueJson, scope }, owner);
        await drainVectorOutbox({ tenantId });
        await upsertFactForPrincipal({ id: ids[1], tenantId, key: `support.second.${scope.scopeType}`,
          valueJson, scope }, owner);
        await drainVectorOutbox({ tenantId });
      }
      const privateScope = { scopeType: "individual" as const, scopeId: ownerId };
      const orgScope = { scopeType: "org" as const, scopeId: tenantId };
      const privatePair = await prisma.factPossibleDuplicate.findFirstOrThrow({ where: {
        tenantId, scopeType: "individual", status: "open" } });
      const dismissAsMember = async (pairId: string) => {
        try {
          await dispatchToolCall({ tool: "brain_dismiss_possible_duplicate", input: {
            tenantId, pairId, operationId: randomUUID()
          } }, undefined, { claims: claims(memberId) });
          return { code: "ok", message: "ok" };
        } catch (error) {
          return { code: (error as { code?: string }).code,
            message: (error as Error).message };
        }
      };
      expect(await dismissAsMember(privatePair.id))
        .toEqual(await dismissAsMember(`missing-${suffix}`));
      for (const tool of ["brain_resume_state", "brain_handoff_state"] as const) {
        const privateRead = await read(tool, ownerId, privateScope);
        expect(privateRead.possibleDuplicates).toEqual(expect.arrayContaining([
          expect.objectContaining({ factCitation: expect.stringMatching(/^fact:\/\//),
            candidateCitation: expect.stringMatching(/^fact:\/\//) })
        ]));
        const memberPrivateRead = await read(tool, memberId, privateScope);
        expect(memberPrivateRead.possibleDuplicates).toEqual([]);
        const memberOrgRead = await read(tool, memberId, orgScope);
        expect(memberOrgRead.possibleDuplicates).toHaveLength(1);
        expect(JSON.stringify(memberOrgRead)).not.toContain(privateIds[0]);
        expect(JSON.stringify(memberOrgRead)).not.toContain(privateIds[1]);
      }
      await prisma.aclRule.create({ data: { id: `deny-${suffix}`, tenantId,
        resourceType: "fact", resourceId: orgIds[1], subjectType: "principal",
        subjectId: memberId, effect: "deny" } });
      for (const tool of ["brain_resume_state", "brain_handoff_state"] as const) {
        expect((await read(tool, memberId, orgScope)).possibleDuplicates).toEqual([]);
      }
      const detected = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
        eventType: "knowledge.fact_possible_duplicate_detected", scopeType: "org" } });
      const detectedRevision = await prisma.workingStateRevision.findFirstOrThrow({ where: {
        tenantId, operationKey: detected.operationKey }, select: { version: true } });
      const ownerDiff = (await dispatchToolCall({ tool: "brain_state_diff", input: {
        tenantId, scope: orgScope,
        fromVersion: `org:${tenantId}:v${detectedRevision.version - 1n}`,
        toVersion: `org:${tenantId}:v${detectedRevision.version}`
      } }, undefined, { claims: claims(ownerId) })).output as { changes: Array<{ key: string; note: string }> };
      expect(ownerDiff.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: detected.id, note: expect.stringMatching(/^fact: /) })
      ]));
      const closureId = `pair-closure-${suffix}`;
      await prisma.eventLog.create({ data: { id: closureId, tenantId,
        scopeType: "org", scopeId: tenantId, actorId: ownerId, kind: "audit",
        eventType: "knowledge.fact_possible_duplicate_closed",
        sourceRef: `fact_duplicate://${closureId}`, resourceType: "fact_duplicate",
        resourceId: closureId, payloadJson: { pairId: closureId,
          factId: orgIds[0], candidateFactId: orgIds[1] },
        idempotencyKey: closureId } });
      for (const tool of ["brain_resume_state", "brain_handoff_state"] as const) {
        expect(JSON.stringify(await read(tool, memberId, orgScope))).not.toContain(detected.id);
      }
      const denials = { fact: { all: false, ids: [orgIds[1]!] } };
      const prismaIds = (await prisma.eventLog.findMany({ where: { tenantId,
        AND: [eventResourceAclWhere(denials)] }, select: { id: true } }))
        .map((row) => row.id);
      expect(prismaIds).not.toContain(detected.id);
      expect(prismaIds).not.toContain(closureId);
      const sqlRows = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM event_log WHERE tenant_id = ${tenantId} ${eventResourceAclSql(denials)}`;
      expect(sqlRows.map((row) => row.id)).not.toContain(detected.id);
      expect(sqlRows.map((row) => row.id)).not.toContain(closureId);
      const timeline = await dispatchToolCall({ tool: "brain_get_timeline", input: {
        tenantId, target: "fact_possible_duplicate_detected", limit: 30
      } }, undefined, { claims: claims(memberId) });
      expect(JSON.stringify(timeline.output)).not.toContain(detected.id);
      const state = await prisma.workingState.findFirstOrThrow({ where: { tenantId,
        scopeType: "org", scopeId: tenantId, stateKey: "last_event" } });
      const diff = await dispatchToolCall({ tool: "brain_state_diff", input: { tenantId,
        scope: orgScope, fromVersion: `org:${tenantId}:v0`,
        toVersion: `org:${tenantId}:v${state.version}` } }, undefined, { claims: claims(memberId) });
      expect(JSON.stringify(diff.output)).not.toContain(detected.id);
      expect(TOOL_DEFINITIONS).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "brain_dismiss_possible_duplicate" })
      ]));
      const pair = await prisma.factPossibleDuplicate.findFirstOrThrow({ where: { tenantId,
        scopeType: "org", status: "open" } });
      await prisma.aclRule.create({ data: { id: `deny-owner-${suffix}`, tenantId,
        resourceType: "fact", resourceId: orgIds[1], subjectType: "principal",
        subjectId: ownerId, effect: "deny" } });
      await expect(dispatchToolCall({ tool: "brain_dismiss_possible_duplicate", input: {
        tenantId, pairId: pair.id, operationId: randomUUID()
      } }, undefined, { claims: claims(ownerId) }))
        .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await prisma.aclRule.delete({ where: { id: `deny-owner-${suffix}` } });
      const operationId = randomUUID();
      const dismissal = await dispatchToolCall({ tool: "brain_dismiss_possible_duplicate", input: {
        tenantId, pairId: pair.id, operationId
      } }, undefined, { claims: claims(ownerId) });
      expect(dismissal.output).toMatchObject({ ok: true, changed: true });
      const retry = await dispatchToolCall({ tool: "brain_dismiss_possible_duplicate", input: {
        tenantId, pairId: pair.id, operationId
      } }, undefined, { claims: claims(ownerId) });
      expect(retry.output).toMatchObject({ ok: true, alreadyApplied: true });
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingStateRevision.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
