import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appendEventLog, prisma } from "@one-brain/ingest-service";
import { startExtractionFixture, type ExtractionFixture } from "./test-extraction.js";

const RUNNING_JOB_OBSERVATION_MS = 1_000;

async function storeHookEvent(fixture: ExtractionFixture): Promise<string> {
  const eventId = `evt_${randomUUID()}`;
  await appendEventLog({
    id: eventId, tenantId: fixture.tenantId, actorId: fixture.actorId, eventType: "hook.userpromptsubmit",
    sourceType: "mcp", sourceRef: "tool://brain_capture_event",
    scope: { scopeType: "individual", scopeId: fixture.actorId },
    payloadJson: {}, idempotencyKey: `cleanup_${eventId}`
  });
  return eventId;
}

describe("extraction fixture cleanup", () => {
  it("keeps the tenant until a projection job that is still running has finished", async () => {
    const fixture = await startExtractionFixture();
    const eventId = await storeHookEvent(fixture);
    const job = await prisma.projectionJob.create({ data: {
      id: randomUUID(), tenantId: fixture.tenantId, eventId, status: "processing", startedAt: new Date()
    } });

    let cleaned = false;
    const cleaning = fixture.cleanup().then(() => {
      cleaned = true;
    });
    await new Promise((resolve) => setTimeout(resolve, RUNNING_JOB_OBSERVATION_MS));
    const tenantsWhileRunning = await prisma.tenant.count({ where: { id: fixture.tenantId } });
    await prisma.projectionJob.updateMany({ where: { id: job.id }, data: { status: "done", finishedAt: new Date() } });
    await cleaning;

    expect(tenantsWhileRunning).toBe(1);
    expect(cleaned).toBe(true);
    expect(await prisma.tenant.count({ where: { id: fixture.tenantId } })).toBe(0);
  }, 30_000);

  it("drops a projection job that no one has started", async () => {
    const fixture = await startExtractionFixture();
    const eventId = await storeHookEvent(fixture);
    await prisma.projectionJob.create({ data: { id: randomUUID(), tenantId: fixture.tenantId, eventId, status: "pending" } });

    await fixture.cleanup();

    expect(await prisma.tenant.count({ where: { id: fixture.tenantId } })).toBe(0);
  }, 30_000);
});
