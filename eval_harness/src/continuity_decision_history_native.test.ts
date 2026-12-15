import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import { describe, expect, it } from "vitest";
import { call, openSession, rows } from "./head_to_head_one_brain.js";

describe.skipIf(!process.env.DATABASE_URL)("native MCP decision revision continuation", () => {
  it("lets a fresh member process inspect the decision's prior rationale", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `tenant-native-decision-${suffix}`;
    const sourceId = `source-native-decision-${suffix}`;
    const receiverId = `receiver-native-decision-${suffix}`;
    const decisionId = `decision-native-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `billing-${suffix}` };

    await prisma.tenant.create({ data: { id: tenantId, name: "Native decision history fixture" } });
    try {
      await prisma.user.createMany({ data: [
        { id: sourceId, email: `${sourceId}@test.local` },
        { id: receiverId, email: `${receiverId}@test.local` }
      ] });
      await prisma.userTenantMembership.createMany({ data: [
        { userId: sourceId, tenantId, role: "owner" },
        { userId: receiverId, tenantId, role: "member" }
      ] });

      const source = await openSession(tenantId, sourceId, ["owner"]);
      try {
        const write = { tenantId, id: decisionId, scope, title: "Hold invoice replay", status: "accepted" };
        await call(source, "brain_record_decision", {
          ...write, rationale: "Delivery IDs have not been checked"
        });
        await call(source, "brain_record_decision", {
          ...write, rationale: "Delivery IDs checked; review evidence before replay", expectedRevision: 1
        });
      } finally {
        await source.client.close();
      }

      const receiver = await openSession(tenantId, receiverId, ["member"]);
      try {
        const tools = await receiver.client.listTools();
        expect(tools.tools.some((tool) => tool.name === "brain_decision_history")).toBe(true);

        const history = await call(receiver, "brain_decision_history", { tenantId, scope, decisionId });
        expect(rows(history.history)).toMatchObject([
          { revision: 2, rationale: "Delivery IDs checked; review evidence before replay", captureKind: "write" },
          { revision: 1, rationale: "Delivery IDs have not been checked", captureKind: "write" }
        ]);
        expect(history.nextBeforeRevision).toBeNull();

        const handoff = await call(receiver, "brain_handoff_state", {
          tenantId, scope, targetActorId: receiverId, profile: "handoff"
        });
        expect(rows(handoff.recentDecisions)).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: decisionId, rationale: "Delivery IDs checked; review evidence before replay" })
        ]));
      } finally {
        await receiver.client.close();
      }
    } finally {
      await prisma.projectionJob.deleteMany({ where: { tenantId } });
      await prisma.eventLink.deleteMany({ where: { tenantId } });
      await prisma.taskOperation.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.factWriteLock.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.evidenceState.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [sourceId, receiverId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 45_000);
});
