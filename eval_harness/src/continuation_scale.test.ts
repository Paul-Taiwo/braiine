import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dispatchToolCall } from "@one-brain/mcp-server";
import { prisma } from "@one-brain/ingest-service";

describe.skipIf(!process.env.DATABASE_URL)("large scoped handoff", () => {
  it("retains old open work, current decisions, and valid facts after long inactivity", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `tenant-idle-${suffix}`;
    const actorId = `actor-idle-${suffix}`;
    const projectId = `project-idle-${suffix}`;
    const taskId = `task-idle-${suffix}`;
    const decisionId = `decision-idle-${suffix}`;
    const factId = `fact-idle-${suffix}`;
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    await prisma.tenant.create({ data: { id: tenantId, name: "Long-idle handoff fixture" } });
    try {
      await Promise.all([
        prisma.task.create({ data: {
          id: taskId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Review unpaid invoices", status: "open", createdAt: old, updatedAt: old
        } }),
        prisma.decision.create({ data: {
          id: decisionId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          title: "Use the current provider", rationale: "Keep settled invoices intact",
          status: "accepted", createdAt: old
        } }),
        prisma.fact.create({ data: {
          id: factId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "billing.current_provider", valueJson: { value: "Lemon Squeezy" },
          confidence: 0.99, createdAt: old, updatedAt: old
        } })
      ]);
      await prisma.decision.createMany({ data: [
        ...Array.from({ length: 12 }, (_, index) => ({
          id: `decision-rejected-${index}-${suffix}`, tenantId, projectId,
          scopeType: "org", scopeId: tenantId, title: `Rejected option ${index}`,
          rationale: "No longer applicable", status: "rejected",
          createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000)
        })),
        {
          id: `decision-archived-${suffix}`, tenantId, projectId,
          scopeType: "org", scopeId: tenantId, title: "Archived option",
          rationale: "Retained for audit", status: "archived", createdAt: new Date()
        }
      ] });

      const now = Math.floor(Date.now() / 1000);
      const claims = {
        sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"],
        iat: now, exp: now + 3600, jti: `idle-${suffix}`
      };
      const resume = await dispatchToolCall({
        tool: "brain_resume_state", input: { tenantId, scope, profile: "standard" }
      }, undefined, { claims });
      const resumeOutput = resume.output as {
        openCommitments: Array<{ id: string }>;
        summary: string;
      };
      expect(resumeOutput.openCommitments.map((row) => row.id)).toContain(taskId);
      expect(resumeOutput.summary).toContain("14 decisions, 1 facts");

      const handoff = await dispatchToolCall({
        tool: "brain_handoff_state", input: { tenantId, scope, profile: "handoff" }
      }, undefined, { claims });
      const output = handoff.output as {
        openCommitments: Array<{ id: string }>;
        recentDecisions: Array<{ id: string }>;
        keyFacts: Array<{ id: string }>;
        brief: string;
        gaps: string[];
      };
      expect(output.openCommitments.map((row) => row.id)).toContain(taskId);
      expect(output.recentDecisions.map((row) => row.id)).toContain(decisionId);
      expect(output.keyFacts.map((row) => row.id)).toContain(factId);
      expect(output.recentDecisions.length).toBeLessThanOrEqual(10);
      expect(output.brief).toContain("Historical decisions (do not treat as current):");
      expect(output.brief).toContain("[archived] Archived option");
      expect(output.gaps).toContain("Additional decisions were omitted by the handoff limit. Search for more before acting.");
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);

  it("keeps decisions and citations when many fact vectors fill the candidate window", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `tenant-scale-${suffix}`;
    const actorId = `actor-scale-${suffix}`;
    const projectId = `project-scale-${suffix}`;
    const decisionId = `decision-scale-${suffix}`;
    const otherDecisionId = `decision-other-${suffix}`;
    const criticalFactId = `fact-critical-${suffix}`;
    const otherFactId = `fact-other-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId, projectId };
    await prisma.tenant.create({ data: { id: tenantId, name: "Large handoff fixture" } });
    try {
      await prisma.decision.create({ data: {
        id: decisionId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
        title: "Review before replay", rationale: "Delivery IDs must be checked", status: "accepted"
      } });
      await prisma.decision.create({ data: {
        id: otherDecisionId, tenantId, projectId: `other-${projectId}`,
        scopeType: "org", scopeId: tenantId,
        title: "Other project decision", rationale: "Must stay elsewhere", status: "accepted"
      } });
      await prisma.fact.createMany({ data: [
        ...Array.from({ length: 80 }, (_, index) => ({
          id: `fact-${String(index).padStart(3, "0")}-${suffix}`,
          tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: `billing.note.${index}`, valueJson: { value: `Note ${index}` }, confidence: 0.7
        })),
        {
          id: criticalFactId, tenantId, projectId, scopeType: "org", scopeId: tenantId,
          key: "billing.current_provider", valueJson: { value: "Lemon Squeezy" }, confidence: 0.99
        },
        {
          id: otherFactId, tenantId, projectId: `other-${projectId}`,
          scopeType: "org", scopeId: tenantId,
          key: "other.private_note", valueJson: { value: "Elsewhere" }, confidence: 0.99
        }
      ] });
      await prisma.vectorRecord.createMany({ data: [
        { vectorId: `a-decision-${suffix}`, tenantId, sourceTable: "decisions", sourceId: decisionId,
          chunkText: "Review before replay", metadataJson: { projectId } },
        ...Array.from({ length: 80 }, (_, index) => ({
          vectorId: `z-fact-${String(index).padStart(3, "0")}-${suffix}`,
          tenantId, sourceTable: "facts", sourceId: `fact-${String(index).padStart(3, "0")}-${suffix}`,
          chunkText: `Note ${index}`, metadataJson: { projectId }
        }))
      ] });

      const now = Math.floor(Date.now() / 1000);
      const result = await dispatchToolCall({
        tool: "brain_handoff_state",
        input: { tenantId, scope, profile: "handoff", targetActorId: actorId }
      }, undefined, { claims: {
        sub: actorId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"],
        iat: now, exp: now + 3600, jti: `scale-${suffix}`
      } });
      const output = result.output as {
        recentDecisions: Array<{ id: string; citation: string }>;
        keyFacts: Array<{ id: string; citation: string }>;
        openCommitments: Array<{ citation: string }>;
        evidenceRefs: string[];
        brief: string;
        gaps: string[];
      };
      expect(output.recentDecisions.map((row) => row.id)).toContain(decisionId);
      expect(output.recentDecisions.map((row) => row.id)).not.toContain(otherDecisionId);
      expect(output.keyFacts.map((row) => row.id)).toContain(criticalFactId);
      expect(output.keyFacts.map((row) => row.id)).not.toContain(otherFactId);
      expect(output.keyFacts.length).toBeLessThanOrEqual(15);
      expect(output.gaps).toContain("Additional current facts were omitted by the handoff limit. Search for more before acting.");
      const listed = [
        ...output.openCommitments.map((row) => row.citation),
        ...output.recentDecisions.map((row) => row.citation),
        ...output.keyFacts.map((row) => row.citation)
      ];
      expect(new Set(output.evidenceRefs)).toEqual(new Set(listed));
      for (const ref of listed) expect(output.brief).toContain(ref);
    } finally {
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
