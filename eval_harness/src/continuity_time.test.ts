import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/ingest-service";
import { describe, expect, it } from "vitest";
import { call, openSession, rows } from "./head_to_head_one_brain.js";

function fixture() {
  const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
    "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
  const tenantId = `tenant-time-${suffix}`;
  const actorId = `actor-${suffix}`;
  const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `project-${suffix}` };
  return { tenantId, actorId, scope, suffix };
}

describe.skipIf(!process.env.DATABASE_URL)("native MCP time boundaries", () => {
  it("keeps a future fact out of handoff until its validity window begins", async () => {
    const input = fixture();
    const factId = `future-${input.suffix}`;
    const currentId = `current-${input.suffix}`;
    const source = await openSession(input.tenantId, input.actorId);
    try {
      await call(source, "brain_upsert_fact", {
        tenantId: input.tenantId, scope: input.scope, id: currentId,
        key: `billing.${input.suffix}.future`, valueJson: { value: "current policy" },
        confidence: 0.99, conflictStrategy: "always_insert"
      });
      await call(source, "brain_upsert_fact", {
        tenantId: input.tenantId, scope: input.scope, id: factId,
        key: `billing.${input.suffix}.future`, valueJson: { value: "next policy" },
        confidence: 0.99, conflictStrategy: "always_insert",
        linkedFactId: currentId, linkKind: "supersedes",
        validFrom: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        validUntil: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
      });
    } finally {
      await source.client.close();
    }

    const receiver = await openSession(input.tenantId, input.actorId);
    try {
      const before = await call(receiver, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(before.keyFacts).some((fact) => fact.id === factId)).toBe(false);
      expect(rows(before.keyFacts).some((fact) => fact.id === currentId)).toBe(true);
      const current = await prisma.fact.findUniqueOrThrow({
        where: { tenantId_id: { tenantId: input.tenantId, id: currentId } }
      });
      expect(current.validUntil?.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);

      await prisma.fact.update({
        where: { tenantId_id: { tenantId: input.tenantId, id: factId } },
        data: { validFrom: new Date(Date.now() - 60_000) }
      });
      await prisma.fact.update({
        where: { tenantId_id: { tenantId: input.tenantId, id: currentId } },
        data: { validUntil: new Date(Date.now() - 60_000) }
      });
      const during = await call(receiver, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(during.keyFacts).some((fact) => fact.id === factId)).toBe(true);
      expect(rows(during.keyFacts).some((fact) => fact.id === currentId)).toBe(false);
    } finally {
      await receiver.client.close();
    }
  }, 45_000);

  it("expires session facts and applies profile retention to old activity", async () => {
    const input = fixture();
    const factId = `session-${input.suffix}`;
    const source = await openSession(input.tenantId, input.actorId);
    let eventId: string;
    try {
      await call(source, "brain_upsert_fact", {
        tenantId: input.tenantId, scope: input.scope, id: factId,
        key: `billing.${input.suffix}.session`, valueJson: { value: "temporary clue" },
        confidence: 0.99, memoryTier: "session", conflictStrategy: "always_insert"
      });
      const event = await call(source, "brain_capture_event", {
        tenantId: input.tenantId, actorId: input.actorId, scope: input.scope,
        eventType: "billing.old_activity", payload: { note: "historical checkpoint" },
        provenance: { idempotencyKey: `old-${input.suffix}` }
      });
      eventId = String(event.eventId);
    } finally {
      await source.client.close();
    }

    const stored = await prisma.fact.findUniqueOrThrow({
      where: { tenantId_id: { tenantId: input.tenantId, id: factId } }
    });
    expect(stored.validUntil?.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect(stored.validUntil?.getTime()).toBeLessThan(Date.now() + 25 * 60 * 60 * 1000);
    await prisma.fact.update({
      where: { tenantId_id: { tenantId: input.tenantId, id: factId } },
      data: { validUntil: new Date(Date.now() - 60_000) }
    });
    await prisma.eventLog.update({ where: { id: eventId }, data: {
      createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    } });

    const receiver = await openSession(input.tenantId, input.actorId);
    try {
      const handoff = await call(receiver, "brain_handoff_state", {
        tenantId: input.tenantId, actorId: input.actorId, targetActorId: input.actorId,
        scope: input.scope, profile: "handoff"
      });
      expect(rows(handoff.keyFacts).some((fact) => fact.id === factId)).toBe(false);

      const search = await call(receiver, "brain_search", {
        tenantId: input.tenantId, actorId: input.actorId,
        query: `billing ${input.suffix} temporary clue`,
        scope: { projectId: input.scope.projectId, channels: [] }
      });
      expect(rows(search.hits).some((hit) => hit.id === factId)).toBe(false);

      const history = await call(receiver, "brain_fact_history", {
        tenantId: input.tenantId, actorId: input.actorId,
        scope: input.scope, factKey: `billing.${input.suffix}.session`
      });
      expect(rows(history.history).some((fact) => fact.id === factId)).toBe(true);
      expect(await prisma.fact.findUnique({ where: { tenantId_id: { tenantId: input.tenantId, id: factId } } })).not.toBeNull();

      const standard = await call(receiver, "brain_resume_state", {
        tenantId: input.tenantId, actorId: input.actorId, scope: input.scope, profile: "standard"
      });
      expect(rows(standard.recentEvents).some((event) => event.id === eventId)).toBe(false);

      const audit = await call(receiver, "brain_resume_state", {
        tenantId: input.tenantId, actorId: input.actorId, scope: input.scope, profile: "audit"
      });
      expect(rows(audit.recentEvents).some((event) => event.id === eventId)).toBe(true);
    } finally {
      await receiver.client.close();
    }
  }, 45_000);
});
