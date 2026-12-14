import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/db";
import { appendEventLog } from "./db.js";
import { enqueueConsolidation, processConsolidationQueue } from "./consolidator.js";
import { upsertDecision } from "@one-brain/continuity-writes/test-fixtures";

const tenantId = `tenant-decision-revisions-${randomUUID()}`;
const decisionId = `decision-${randomUUID()}`;
const queueActor = `queue-actor-${randomUUID()}`;
const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: "billing" };

beforeAll(async () => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }
  });
  await prisma.tenant.create({ data: { id: tenantId, name: "Decision revision test" } });
  await prisma.user.create({ data: { id: queueActor, email: `queue-${tenantId}@test.local` } });
  await prisma.userTenantMembership.create({ data: { tenantId, userId: queueActor, role: "owner" } });
}, 30_000);

afterAll(async () => {
  await prisma.eventLog.deleteMany({ where: { tenantId } });
  await prisma.workingState.deleteMany({ where: { tenantId } });
  await prisma.evidenceState.deleteMany({ where: { tenantId } });
  await prisma.vectorRecord.deleteMany({ where: { tenantId } });
  await prisma.decision.deleteMany({ where: { tenantId } });
  await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
  await prisma.user.deleteMany({ where: { id: queueActor } });
});

describe("decision revision ledger", () => {
  it("captures MCP, queued projection, and web-style mutations atomically", async () => {
    const first = {
      id: decisionId,
      tenantId,
      title: "Hold invoice replay",
      rationale: "Delivery IDs have not been checked",
      status: "accepted",
      storedBy: "source-actor",
      scope
    };
    await upsertDecision(first);
    await upsertDecision({ ...first, rationale: "Compare delivery IDs before replay" });
    await upsertDecision({ ...first, rationale: "Compare delivery IDs before replay" });

    expect(await prisma.decision.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: decisionId } }
    })).toMatchObject({ revision: 2, rationale: "Compare delivery IDs before replay" });

    const event = await appendEventLog({
      id: `event-${randomUUID()}`,
      tenantId,
      scope,
      eventType: "decision.updated",
      actorId: queueActor,
      sourceRef: "test://queue",
      idempotencyKey: `decision-update-${randomUUID()}`,
      payloadJson: {
        id: decisionId,
        title: "Hold invoice replay",
        rationale: "Comparison complete; review evidence before replay",
        status: "accepted",
        expectedRevision: 2
      }
    });
    await enqueueConsolidation({ tenantId, eventId: event.id }, { processImmediately: false });
    expect(await processConsolidationQueue({ tenantId, eventId: event.id, maxJobs: 1 })).toBe(1);
    await prisma.decision.update({
      where: { tenantId_id: { tenantId, id: decisionId } },
      data: { status: "archived", archivedFromStatus: "accepted" }
    });

    const versions = await prisma.decisionRevision.findMany({
      where: { tenantId, decisionId }, orderBy: { revision: "asc" }
    });
    expect(versions.map((row) => [row.revision, row.rationale, row.status])).toEqual([
      [1, "Delivery IDs have not been checked", "accepted"],
      [2, "Compare delivery IDs before replay", "accepted"],
      [3, "Comparison complete; review evidence before replay", "accepted"],
      [4, "Comparison complete; review evidence before replay", "archived"]
    ]);
    expect(versions.every((row) => row.captureKind === "write")).toBe(true);

    await expect(prisma.$transaction(async (tx) => {
      await tx.decision.update({
        where: { tenantId_id: { tenantId, id: decisionId } },
        data: { rationale: "This write must roll back" }
      });
      throw new Error("simulate rollback");
    })).rejects.toThrow("simulate rollback");
    expect((await prisma.decision.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: decisionId } }
    })).revision).toBe(4);
    expect(await prisma.decisionRevision.count({ where: { tenantId, decisionId } })).toBe(4);
  }, 30_000);
});
