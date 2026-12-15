import { createHmac, randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import { describe, expect, it } from "vitest";
import { call, openSession, rows } from "./head_to_head_one_brain.js";

const apiUrl = process.env.LIVE_PLATFORM_API_URL;
const jwtSecret = process.env.JWT_SECRET;

function signedAccessToken(userId: string, tenantId: string, role: string): string {
  if (!jwtSecret) throw new Error("JWT_SECRET is required");
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({
      sub: userId,
      tenant_id: tenantId,
      roles: [role],
      scopes: ["brain.read", "brain.write"],
      iat: now,
      exp: now + 600,
      jti: `live-parity-${randomUUID()}`
    })
  ].join(".");
  const signature = createHmac("sha256", jwtSecret).update(content).digest("base64url");
  return `${content}.${signature}`;
}

async function apiGet(path: string, token: string): Promise<{ status: number; data: Record<string, unknown> }> {
  if (!apiUrl) throw new Error("LIVE_PLATFORM_API_URL is required");
  const response = await fetch(new URL(path, apiUrl), {
    headers: { Authorization: `Bearer ${token}` }
  });
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`Unexpected API response for ${path}`);
  }
  const record = body as Record<string, unknown>;
  return {
    status: response.status,
    data: record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? record.data as Record<string, unknown>
      : record
  };
}

function knowledgeItems(result: { status: number; data: Record<string, unknown> }) {
  expect(result.status).toBe(200);
  return rows(result.data.items);
}

async function cleanFixture(tenantId: string, userIds: string[]): Promise<void> {
  await prisma.projectionJob.deleteMany({ where: { tenantId } });
  await prisma.eventLink.deleteMany({ where: { tenantId } });
  await prisma.taskOperation.deleteMany({ where: { tenantId } });
  await prisma.vectorRecord.deleteMany({ where: { tenantId } });
  await prisma.factWriteLock.deleteMany({ where: { tenantId } });
  await prisma.packetTrace.deleteMany({ where: { tenantId } });
  await prisma.workingState.deleteMany({ where: { tenantId } });
  await prisma.evidenceState.deleteMany({ where: { tenantId } });
  await prisma.eventLog.deleteMany({ where: { tenantId } });
  await prisma.commitment.deleteMany({ where: { tenantId } });
  await prisma.task.deleteMany({ where: { tenantId } });
  await prisma.fact.deleteMany({ where: { tenantId } });
  await prisma.decision.deleteMany({ where: { tenantId } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.tenant.delete({ where: { id: tenantId } });
}

describe.skipIf(!apiUrl || !jwtSecret || !process.env.DATABASE_URL)(
  "live native MCP and authenticated Platform API parity",
  () => {
    it("keeps shared and private records aligned across clients and revokes a removed member", async () => {
      const suffix = randomUUID().replaceAll("-", "");
      const tenantId = `tenant-live-parity-${suffix}`;
      const ownerId = `owner-live-parity-${suffix}`;
      const memberId = `member-live-parity-${suffix}`;
      const taskId = `task-live-parity-${suffix}`;
      const factId = `fact-live-parity-${suffix}`;
      const projectId = `project-live-parity-${suffix}`;
      const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
      const task = { tenantId, scope, id: taskId, title: `Finish continuity check ${suffix}`, status: "open" };
      let created = false;

      await prisma.tenant.create({ data: { id: tenantId, name: "Disposable live parity fixture" } });
      created = true;
      try {
        await prisma.user.createMany({ data: [
          { id: ownerId, email: `owner-${suffix}@live-parity.test` },
          { id: memberId, email: `member-${suffix}@live-parity.test` }
        ] });
        await prisma.userTenantMembership.createMany({ data: [
          { userId: ownerId, tenantId, role: "owner" },
          { userId: memberId, tenantId, role: "member" }
        ] });
        const ownerToken = signedAccessToken(ownerId, tenantId, "owner");
        const memberToken = signedAccessToken(memberId, tenantId, "member");

        const source = await openSession(tenantId, ownerId);
        try {
          expect(await call(source, "brain_record_task", task)).toMatchObject({ ok: true, revision: 1 });
          expect(await call(source, "brain_upsert_fact", {
            tenantId,
            scope: { scopeType: "individual", scopeId: ownerId, projectId },
            id: factId,
            key: `continuity.${suffix}.private`,
            valueJson: { value: "owner-only" },
            confidence: 0.99
          })).toMatchObject({ ok: true });
        } finally {
          await source.client.close();
        }

        const ownerTasks = knowledgeItems(await apiGet("/knowledge/items?type=task", ownerToken));
        const memberTasks = knowledgeItems(await apiGet("/knowledge/items?type=task", memberToken));
        expect(ownerTasks.some((item) => item.id === taskId)).toBe(true);
        expect(memberTasks.some((item) => item.id === taskId)).toBe(true);
        const ownerFacts = knowledgeItems(await apiGet("/knowledge/items?type=fact", ownerToken));
        const memberFacts = knowledgeItems(await apiGet("/knowledge/items?type=fact", memberToken));
        expect(ownerFacts.some((item) => item.id === factId)).toBe(true);
        expect(memberFacts.some((item) => item.id === factId)).toBe(false);

        const ownerReader = await openSession(tenantId, ownerId);
        try {
          const handoff = await call(ownerReader, "brain_handoff_state", {
            tenantId, actorId: ownerId, targetActorId: ownerId, scope, profile: "handoff"
          });
          expect(rows(handoff.openCommitments).some((item) => item.id === taskId)).toBe(true);
          expect(JSON.stringify(handoff)).toContain(factId);
        } finally {
          await ownerReader.client.close();
        }

        const member = await openSession(tenantId, memberId, ["member"]);
        try {
          const handoff = await call(member, "brain_handoff_state", {
            tenantId, actorId: memberId, targetActorId: memberId, scope, profile: "handoff"
          });
          expect(rows(handoff.openCommitments).some((item) => item.id === taskId)).toBe(true);
          expect(JSON.stringify(handoff)).not.toContain(factId);
        } finally {
          await member.client.close();
        }

        const updater = await openSession(tenantId, ownerId);
        try {
          expect(await call(updater, "brain_record_task", {
            ...task, status: "done", expectedRevision: 1, operationId: `finish-${taskId}`
          })).toMatchObject({ ok: true, revision: 2 });
          const handoff = await call(updater, "brain_handoff_state", {
            tenantId, actorId: ownerId, targetActorId: ownerId, scope, profile: "handoff"
          });
          expect(rows(handoff.openCommitments).some((item) => item.id === taskId)).toBe(false);
        } finally {
          await updater.client.close();
        }

        const afterDone = knowledgeItems(await apiGet("/knowledge/items?type=task", memberToken));
        expect(afterDone.find((item) => item.id === taskId)?.metadata).toMatchObject({ status: "done" });
        const dashboard = await apiGet("/dashboard/overview", memberToken);
        expect(dashboard.status).toBe(200);
        expect(dashboard.data.continuityHealth).toMatchObject({ openCommitments: 0 });

        await prisma.userTenantMembership.delete({
          where: { userId_tenantId: { userId: memberId, tenantId } }
        });
        expect((await apiGet("/knowledge/items?type=task", memberToken)).status).toBe(401);
        expect((await apiGet("/knowledge/items?type=task", ownerToken)).status).toBe(200);
        const removedMember = await openSession(tenantId, memberId, ["member"]);
        try {
          await expect(call(removedMember, "brain_handoff_state", {
            tenantId, actorId: memberId, targetActorId: memberId, scope, profile: "handoff"
          })).rejects.toThrow();
        } finally {
          await removedMember.client.close();
        }
      } finally {
        if (created) await cleanFixture(tenantId, [ownerId, memberId]);
      }
    }, 90_000);

    it("separates reused project and record IDs across tenants while keeping agent project reads scoped", async () => {
      const suffix = randomUUID().replaceAll("-", "");
      const projectId = `shared-project-${suffix}`;
      const otherProjectId = `other-project-${suffix}`;
      const taskId = `reused-task-${suffix}`;
      const decisionId = `reused-decision-${suffix}`;
      const factId = `reused-fact-${suffix}`;
      const tenants = [
        { id: `tenant-alpha-${suffix}`, userId: `alpha-${suffix}`, label: "Alpha" },
        { id: `tenant-beta-${suffix}`, userId: `beta-${suffix}`, label: "Beta" }
      ];
      const created: string[] = [];

      try {
        for (const tenant of tenants) {
          await prisma.tenant.create({ data: { id: tenant.id, name: `${tenant.label} isolation fixture` } });
          created.push(tenant.id);
          await prisma.user.create({ data: { id: tenant.userId, email: `${tenant.userId}@live-parity.test` } });
          await prisma.userTenantMembership.create({ data: {
            userId: tenant.userId, tenantId: tenant.id, role: "owner"
          } });

          const writer = await openSession(tenant.id, tenant.userId);
          try {
            const scope = { scopeType: "org" as const, scopeId: tenant.id, projectId };
            expect(await call(writer, "brain_record_task", {
              tenantId: tenant.id, scope, id: taskId,
              title: `${tenant.label} project task`, status: "open"
            })).toMatchObject({ ok: true, revision: 1 });
            expect(await call(writer, "brain_record_decision", {
              tenantId: tenant.id, scope, id: decisionId,
              title: `${tenant.label} project decision`, rationale: `${tenant.label} rationale`, status: "accepted"
            })).toMatchObject({ ok: true });
            expect(await call(writer, "brain_upsert_fact", {
              tenantId: tenant.id, scope, id: factId,
              key: `provider.${suffix}`, valueJson: { value: `${tenant.label} provider` }, confidence: 0.99
            })).toMatchObject({ ok: true });
            if (tenant.label === "Alpha") {
              expect(await call(writer, "brain_record_task", {
                tenantId: tenant.id,
                scope: { ...scope, projectId: otherProjectId },
                id: `other-task-${suffix}`, title: "Alpha other-project task", status: "open"
              })).toMatchObject({ ok: true, revision: 1 });
            }
          } finally {
            await writer.client.close();
          }
        }

        for (const tenant of tenants) {
          const token = signedAccessToken(tenant.userId, tenant.id, "owner");
          const taskItems = knowledgeItems(await apiGet("/knowledge/items?type=task", token));
          const decisionItems = knowledgeItems(await apiGet("/knowledge/items?type=decision", token));
          const factItems = knowledgeItems(await apiGet("/knowledge/items?type=fact", token));
          expect(taskItems.find((item) => item.id === taskId)?.title).toBe(`${tenant.label} project task`);
          expect(decisionItems.find((item) => item.id === decisionId)?.title).toBe(`${tenant.label} project decision`);
          expect(factItems.find((item) => item.id === factId)?.summary).toContain(`${tenant.label} provider`);
          expect(JSON.stringify({ taskItems, decisionItems, factItems })).not.toContain(
            `${tenant.label === "Alpha" ? "Beta" : "Alpha"} provider`
          );

          const reader = await openSession(tenant.id, tenant.userId);
          try {
            const handoff = await call(reader, "brain_handoff_state", {
              tenantId: tenant.id, actorId: tenant.userId,
              scope: { scopeType: "org", scopeId: tenant.id, projectId }, profile: "handoff"
            });
            expect(rows(handoff.openCommitments).find((item) => item.id === taskId)?.title).toBe(
              `${tenant.label} project task`
            );
            expect(JSON.stringify(handoff)).toContain(`${tenant.label} rationale`);
            expect(JSON.stringify(handoff)).toContain(`${tenant.label} provider`);
            expect(JSON.stringify(handoff)).not.toContain("other-project task");
            expect(JSON.stringify(handoff)).not.toContain(
              `${tenant.label === "Alpha" ? "Beta" : "Alpha"} provider`
            );
          } finally {
            await reader.client.close();
          }
        }

        // The web Knowledge Base is intentionally workspace-wide. The extra
        // Alpha project is visible there but excluded from its scoped MCP handoff.
        const alphaToken = signedAccessToken(tenants[0].userId, tenants[0].id, "owner");
        expect(knowledgeItems(await apiGet("/knowledge/items?type=task", alphaToken))
          .some((item) => item.title === "Alpha other-project task")).toBe(true);

        const forgedTenantToken = signedAccessToken(tenants[0].userId, tenants[1].id, "owner");
        expect((await apiGet("/knowledge/items?type=task", forgedTenantToken)).status).toBe(401);
        const wrongTenantClient = await openSession(tenants[1].id, tenants[0].userId);
        try {
          await expect(call(wrongTenantClient, "brain_handoff_state", {
            tenantId: tenants[1].id, actorId: tenants[0].userId,
            scope: { scopeType: "org", scopeId: tenants[1].id, projectId }, profile: "handoff"
          })).rejects.toThrow();
        } finally {
          await wrongTenantClient.client.close();
        }
      } finally {
        for (const tenant of tenants) {
          if (created.includes(tenant.id)) await cleanFixture(tenant.id, [tenant.userId]);
        }
      }
    }, 120_000);
  }
);
