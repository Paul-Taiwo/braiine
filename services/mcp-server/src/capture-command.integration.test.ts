import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@one-brain/db";
import { withContinuityClock } from "@one-brain/continuity-writes";
import { processConsolidationQueue } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("capture command identity", () => {
  it("projects evidence links even when projection runs as soon as the command commits", async () => {
    const suffix = randomUUID();
    const tenantId = `capture-${suffix}`;
    const ownerId = `owner-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: ownerId, email: `${ownerId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: ownerId, role: "owner" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: ownerId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const originalCreate = prisma.eventLink.create.bind(prisma.eventLink);
    const createSpy = vi.spyOn(prisma.eventLink, "create").mockImplementation((async (args: Parameters<typeof prisma.eventLink.create>[0]) => {
      await processConsolidationQueue({ tenantId, eventId: args.data.eventId, maxJobs: 1 });
      return originalCreate(args);
    }) as never);
    try {
      const response = await dispatchToolCall({ tool: "brain_capture_event", input: {
        tenantId, scope: { scopeType: "org", scopeId: tenantId }, eventType: "note.recorded",
        payload: { text: "A linked note" },
        provenance: { idempotencyKey: `capture-${suffix}`,
          evidenceLinks: [{ linkType: "citation", targetRef: "fact://reference" }] }
      } }, undefined, { claims });
      const eventId = (response.output as { eventId: string }).eventId;
      await vi.waitFor(async () => {
        await processConsolidationQueue({ tenantId, eventId, maxJobs: 1 });
        const evidence = await prisma.evidenceState.findUnique({
          where: { tenantId_eventId: { tenantId, eventId } }
        });
        expect(evidence?.linksJson).toMatchObject([{ linkType: "citation", targetRef: "fact://reference" }]);
      }, { timeout: 5_000, interval: 50 });
    } finally {
      createSpy.mockRestore();
    }
  });

  it("replays a convention capture with the same idempotency key", async () => {
    const suffix = randomUUID();
    const tenantId = `capture-${suffix}`;
    const ownerId = `owner-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: ownerId, email: `${ownerId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: ownerId, role: "owner" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: ownerId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const request = { tool: "brain_capture_event" as const, input: {
      tenantId, scope: { scopeType: "org", scopeId: tenantId },
      eventType: "convention.recorded", payload: { id: "c19", key: "review.required", value: "summit-39" },
      provenance: { idempotencyKey: `capture-${suffix}` }
    } };
    const first = await dispatchToolCall(request, undefined, { claims });
    const second = await dispatchToolCall(request, undefined, { claims });
    expect((second.output as { eventId: string }).eventId).toBe((first.output as { eventId: string }).eventId);
  });

  it("stores two captures of one type that arrive at the same instant", async () => {
    const suffix = randomUUID();
    const tenantId = `capture-${suffix}`;
    const ownerId = `owner-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: ownerId, email: `${ownerId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: ownerId, role: "owner" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: ownerId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const instant = new Date("2026-12-16T10:00:00.000Z");
    const capture = (text: string) => dispatchToolCall({ tool: "brain_capture_event", input: {
      tenantId, scope: { scopeType: "org", scopeId: tenantId },
      eventType: "note.recorded", payload: { text }
    } }, undefined, { claims });
    const [first, second] = await withContinuityClock(() => instant, () => Promise.all([capture("first"), capture("second")]));
    const firstId = (first.output as { eventId: string }).eventId;
    const secondId = (second.output as { eventId: string }).eventId;
    expect(secondId).not.toBe(firstId);
    expect(await prisma.eventLog.count({ where: { id: { in: [firstId, secondId] } } })).toBe(2);
  });

  it("uses the authenticated principal for the command and audit", async () => {
    const suffix = randomUUID();
    const tenantId = `capture-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const forgedId = `forged-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: forgedId, email: `${forgedId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: ownerId, role: "owner" },
      { tenantId, userId: forgedId, role: "owner" }
    ] });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: ownerId, tenant_id: tenantId, roles: ["owner"],
      scopes: ["brain.read", "brain.write"], iat: now, exp: now + 3600, jti: suffix };
    const response = await dispatchToolCall({ tool: "brain_capture_event", input: {
      tenantId, actorId: forgedId, scope: { scopeType: "org", scopeId: tenantId },
      eventType: "note.recorded", payload: { text: "Review outcome" },
      provenance: { storedBy: forgedId, idempotencyKey: `capture-${suffix}` }
    } }, undefined, { claims });
    const eventId = (response.output as { eventId: string }).eventId;
    const command = await prisma.eventLog.findUniqueOrThrow({ where: { id: eventId } });
    expect(command).toMatchObject({ kind: "command", actorId: ownerId });
    expect(command.provenanceJson).toMatchObject({ storedBy: ownerId });
    await processConsolidationQueue({ tenantId, eventId, maxJobs: 1 });
    await vi.waitFor(async () => {
      expect(await prisma.eventLog.findFirst({ where: { tenantId, kind: "audit", sourceRef: `event://${eventId}` } }))
        .toMatchObject({ actorId: ownerId });
    }, { timeout: 5_000, interval: 50 });
  });
});
