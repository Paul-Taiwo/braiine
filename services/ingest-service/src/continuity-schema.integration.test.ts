import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("continuity write schema", () => {
  it("stores separate audit events under one operation key", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const operationKey = `operation-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      const first = await prisma.eventLog.create({ data: {
        id: randomUUID(), tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "knowledge.fact_created", kind: "audit", operationKey,
        sourceRef: "fact://first", payloadJson: { id: "first" },
        idempotencyKey: `audit:${randomUUID()}`
      } });
      const second = await prisma.eventLog.create({ data: {
        id: randomUUID(), tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "knowledge.fact_archived", kind: "audit", operationKey,
        sourceRef: "fact://second", payloadJson: { id: "second" },
        idempotencyKey: `audit:${randomUUID()}`
      } });
      const rows = await prisma.eventLog.findMany({ where: { tenantId, operationKey } });
      expect(rows.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
      expect(rows.map((row) => row.kind)).toEqual(["audit", "audit"]);
    } finally {
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("keeps a fact revision after its record is hard-deleted", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const factId = `fact-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.fact.create({ data: {
        id: factId, tenantId, key: "review.process", valueJson: { value: "Approval required" },
        scopeType: "org", scopeId: tenantId
      } });
      expect(await prisma.factRevision.count({ where: { tenantId, factId } })).toBe(1);
      await prisma.fact.delete({ where: { tenantId_id: { tenantId, id: factId } } });
      expect(await prisma.factRevision.count({ where: { tenantId, factId } })).toBe(2);
      expect((await prisma.factRevision.findFirst({ where: { tenantId, factId }, orderBy: { captureSeq: "desc" } }))?.captureKind).toBe("delete");
    } finally {
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.factRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("keeps a decision revision after its record is hard-deleted", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const decisionId = `decision-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.decision.create({ data: {
        id: decisionId, tenantId, title: "Require approval", status: "accepted",
        scopeType: "org", scopeId: tenantId
      } });
      expect(await prisma.decisionRevision.count({ where: { tenantId, decisionId } })).toBe(1);
      await prisma.decision.delete({ where: { tenantId_id: { tenantId, id: decisionId } } });
      expect(await prisma.decisionRevision.count({ where: { tenantId, decisionId } })).toBe(2);
      expect((await prisma.decisionRevision.findFirst({ where: { tenantId, decisionId }, orderBy: { revision: "desc" } }))?.captureKind).toBe("delete");
    } finally {
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.decisionRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("continues a decision revision when a deleted id is recreated", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const decisionId = `src_dec_${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      const data = {
        id: decisionId, tenantId, title: "Approval gate", status: "accepted",
        scopeType: "org", scopeId: tenantId
      };
      const first = await prisma.decision.create({ data });
      expect(first.revision).toBe(1);
      await prisma.decision.delete({ where: { tenantId_id: { tenantId, id: decisionId } } });
      const recreated = await prisma.decision.create({ data: { ...data, title: "Revised gate" } });
      expect(recreated.revision).toBe(3);
      expect((await prisma.decisionRevision.findMany({
        where: { tenantId, decisionId }, orderBy: { revision: "asc" }
      })).map((row) => [row.revision, row.captureKind])).toEqual([
        [1, "write"], [2, "delete"], [3, "write"]
      ]);
    } finally {
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.decisionRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("keeps a task revision after its record is hard-deleted", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const taskId = `task-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.task.create({ data: {
        id: taskId, tenantId, title: "Review change", status: "open",
        scopeType: "org", scopeId: tenantId
      } });
      expect(await prisma.taskRevision.count({ where: { tenantId, taskId } })).toBe(1);
      await prisma.task.delete({ where: { tenantId_id: { tenantId, id: taskId } } });
      expect(await prisma.taskRevision.count({ where: { tenantId, taskId } })).toBe(2);
      expect((await prisma.taskRevision.findFirst({ where: { tenantId, taskId }, orderBy: { captureSeq: "desc" } }))?.captureKind).toBe("delete");
    } finally {
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.taskRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("stores a fact concurrency revision independent of its history sequence", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const factId = `fact-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      const created = await prisma.fact.create({ data: {
        id: factId, tenantId, key: "review.process", valueJson: { value: "First" },
        scopeType: "org", scopeId: tenantId
      } });
      expect(created.revision).toBe(1);
      const updated = await prisma.fact.update({
        where: { tenantId_id: { tenantId, id: factId } },
        data: { valueJson: { value: "Second" }, revision: { increment: 1 } }
      });
      expect(updated.revision).toBe(2);
      expect(await prisma.factRevision.count({ where: { tenantId, factId } })).toBe(2);
    } finally {
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.factRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("stores one durable receipt per tenant and operation key", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const operationKey = randomUUID();
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      const data = {
        tenantId, operationKey, principalType: "user", principalId: "owner",
        action: "createFact", targetType: "fact", targetId: "fact-1",
        payloadHash: "hash-1", resultJson: { id: "fact-1", revision: 1 }
      };
      await prisma.continuityOperation.create({ data });
      await expect(prisma.continuityOperation.create({ data: { ...data, payloadHash: "hash-2" } }))
        .rejects.toMatchObject({ code: "P2002" });
      expect((await prisma.continuityOperation.findUnique({
        where: { tenantId_operationKey: { tenantId, operationKey } }
      }))?.resultJson).toEqual(data.resultJson);
    } finally {
      await prisma.continuityOperation.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("keeps an unsent enqueue durable for a later dispatcher attempt", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const id = randomUUID();
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.continuityOutbox.create({ data: {
        id, tenantId, queueName: "projection", jobKey: `projection:${id}`,
        payloadJson: { eventId: id }
      } });
      expect(await prisma.continuityOutbox.findMany({ where: {
        tenantId, status: "pending", sentAt: null
      } })).toMatchObject([{ id, attempts: 0 }]);
    } finally {
      await prisma.continuityOutbox.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("rejects duplicate vectors for one source record", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      const data = { tenantId, sourceTable: "facts", sourceId: "fact-1", chunkText: "text" };
      await prisma.vectorRecord.create({ data: { ...data, vectorId: randomUUID() } });
      await expect(prisma.vectorRecord.create({ data: { ...data, vectorId: randomUUID() } }))
        .rejects.toMatchObject({ code: "P2002" });
    } finally {
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("keeps convention history after the source convention is deleted", async () => {
    const tenantId = `write-schema-${randomUUID()}`;
    const conventionId = randomUUID();
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.convention.create({ data: {
        id: conventionId, tenantId, scopeType: "org", scopeId: tenantId,
        key: "review", value: "required", source: "human"
      } });
      expect(await prisma.conventionRevision.count({ where: { tenantId, conventionId } })).toBe(1);
      await prisma.convention.delete({ where: { id: conventionId } });
      expect(await prisma.conventionRevision.count({ where: { tenantId, conventionId } })).toBe(2);
      expect((await prisma.conventionRevision.findFirst({
        where: { tenantId, conventionId }, orderBy: { captureSeq: "desc" }
      }))?.captureKind).toBe("delete");
    } finally {
      await prisma.convention.deleteMany({ where: { tenantId } });
      await prisma.conventionRevision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });
});
