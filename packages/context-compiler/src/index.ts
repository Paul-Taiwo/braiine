import { randomUUID } from "node:crypto";
import type { ContextPacketInput, ContextPacketOutput } from "@one-brain/contracts";
import { compileCandidateSet } from "@one-brain/memory-core";
import { listConventions, prisma } from "@one-brain/ingest-service";

// Facts below this confidence threshold are excluded from context packets
// to avoid surfacing low-quality or speculative data.
const MIN_CONFIDENCE = 0.6;

// These are system-level defaults injected for all tenants when no DB convention overrides the key.
// They appear with source "system:default" so tenant operators can identify their origin.
const DEFAULT_CONVENTIONS = [
  { key: "handoff.required_on_task_done", value: "true", source: "system:default" },
  { key: "store.decisions_with_rationale", value: "true", source: "system:default" },
  { key: "prefer.scope_strict_context", value: "true", source: "system:default" }
] as const;

function buildSummary(input: ContextPacketInput, counts: { facts: number; decisions: number; tasks: number }): string {
  return `Context for ${input.task}: ${counts.facts} facts, ${counts.decisions} decisions, ${counts.tasks} tasks considered.`;
}

function detectGaps(candidates: Awaited<ReturnType<typeof compileCandidateSet>>, hasConventions: boolean): string[] {
  const gaps: string[] = [];

  if (candidates.facts.length === 0 && candidates.decisions.length === 0 && candidates.tasks.length === 0) {
    gaps.push("No prior context found for this scope. This appears to be a new project.");
  } else {
    if (candidates.decisions.length === 0) {
      gaps.push("No decisions recorded. Key architectural or design choices should be stored.");
    }
    const hasHandoff = candidates.facts.some(
      (f) => f.key.includes("handoff") || f.key.includes("architecture") || f.key.includes("summary")
    );
    if (!hasHandoff && candidates.facts.length > 0) {
      gaps.push("No handoff summary found. Prior work exists but lacks a structured overview for incoming agents.");
    }
  }

  if (!hasConventions) {
    gaps.push("No conventions established for this scope. Consider defining working norms.");
  }

  return gaps;
}

export async function compileContextPacket(input: ContextPacketInput): Promise<ContextPacketOutput> {
  if (input.budget.maxTokens < 80) {
    const error = new Error("Budget is below minimum viable context threshold");
    (error as Error & { code?: string }).code = "BUDGET_TOO_LOW";
    throw error;
  }

  // listConventions now cascades: org → project → individual scope.
  // A single call with the agent's individual scope returns all applicable conventions.
  const [candidates, cascadedConventions] = await Promise.all([
    compileCandidateSet(input),
    listConventions({ tenantId: input.tenantId, scope: { scopeType: "individual", scopeId: input.actorId } })
  ]);

  // Merge cascaded conventions with hardcoded defaults (cascaded wins on duplicate keys).
  const seenKeys = new Set<string>(cascadedConventions.map((c) => c.key));
  const conventions: Array<{ key: string; value: string; source: string }> = [
    ...cascadedConventions,
    ...DEFAULT_CONVENTIONS.filter((c) => !seenKeys.has(c.key))
  ];

  const gaps = detectGaps(candidates, cascadedConventions.length > 0);

  // Apply confidence threshold before budget allocation. A null confidence means
  // "unscored", not "low quality" — treat it as passing the threshold.
  const facts = candidates.facts
    .filter((fact) => (fact.confidence ?? MIN_CONFIDENCE) >= MIN_CONFIDENCE)
    .map((fact) => ({
      id: fact.id,
      text: `${fact.key}: ${JSON.stringify(fact.valueJson)}`,
      source: fact.sourceRef ?? "facts",
      confidence: fact.confidence ?? MIN_CONFIDENCE
    }));

  const decisions = candidates.decisions.map((d) => ({
    id: d.id,
    text: d.rationale ? `${d.title} — ${d.rationale}` : d.title
  }));

  const tasks = candidates.tasks.map((t) => ({
    id: t.id,
    text: t.title,
    status: t.status
  }));

  const allCitations = [
    ...facts.map((f) => ({ id: f.id, ref: `fact://${f.id}` })),
    ...decisions.map((d) => ({ id: d.id, ref: `decision://${d.id}` })),
    ...tasks.map((t) => ({ id: t.id, ref: `task://${t.id}` }))
  ];

  const maxItems = Math.max(3, Math.floor(input.budget.maxTokens / 45));
  const boundedFacts = facts.slice(0, Math.max(1, Math.floor(maxItems * 0.45)));
  const boundedDecisions = decisions.slice(0, Math.max(1, Math.floor(maxItems * 0.25)));
  const boundedTasks = tasks.slice(0, Math.max(1, Math.floor(maxItems * 0.3)));

  const citationsFor = () =>
    allCitations.filter(
      (citation) =>
        boundedFacts.some((fact) => fact.id === citation.id) ||
        boundedDecisions.some((decision) => decision.id === citation.id) ||
        boundedTasks.some((task) => task.id === citation.id)
    );
  const estimateFor = (citations: typeof allCitations) =>
    Math.ceil(JSON.stringify({ boundedFacts, boundedDecisions, boundedTasks, boundedCitations: citations }).length / 4);

  // Enforce the token budget: drop the lowest-ranked item (arrays are already in
  // rank order) until the estimate fits, or nothing is left to drop.
  let boundedCitations = citationsFor();
  let estimatedTokens = estimateFor(boundedCitations);
  while (estimatedTokens > input.budget.maxTokens) {
    const largest = [boundedTasks, boundedDecisions, boundedFacts]
      .filter((arr) => arr.length > 0)
      .sort((a, b) => b.length - a.length)[0];
    if (!largest) break;
    largest.pop();
    boundedCitations = citationsFor();
    estimatedTokens = estimateFor(boundedCitations);
  }

  const keptItems = boundedFacts.length + boundedDecisions.length + boundedTasks.length;
  const totalItems = facts.length + decisions.length + tasks.length;
  const droppedItems = totalItems - keptItems;
  const truncationApplied = droppedItems > 0 || estimatedTokens > input.budget.maxTokens;

  // 1-hop graph expansion: follow mentions/affects edges from bounded result IDs
  const seedIds = [
    ...boundedFacts.map((f) => f.id),
    ...boundedDecisions.map((d) => d.id),
    ...boundedTasks.map((t) => t.id)
  ];

  const relatedEntities: ContextPacketOutput["relatedEntities"] = [];
  if (seedIds.length > 0) {
    const edges = await prisma.entityEdge.findMany({
      where: {
        tenantId: input.tenantId,
        edgeKind: { in: ["mentions", "affects", "related_to"] },
        OR: [{ fromId: { in: seedIds } }, { toId: { in: seedIds } }]
      },
      select: { fromId: true, fromType: true, toId: true, toType: true, edgeKind: true },
      take: 30
    });

    const entityIds = [...new Set(
      edges.flatMap((e) => {
        const neighbor = seedIds.includes(e.fromId) ? e.toId : e.fromId;
        return [neighbor];
      }).filter((id) => !seedIds.includes(id))
    )];

    if (entityIds.length > 0) {
      const entities = await prisma.entity.findMany({
        where: { id: { in: entityIds }, tenantId: input.tenantId },
        select: { id: true, entityType: true, name: true, attrsJson: true }
      });

      const edgeKindFor = (id: string) =>
        edges.find((e) => e.toId === id || e.fromId === id)?.edgeKind ?? "related_to";

      for (const e of entities) {
        relatedEntities.push({
          id: e.id,
          entityType: e.entityType,
          name: e.name,
          attrs: e.attrsJson as Record<string, unknown>,
          via: edgeKindFor(e.id)
        });
      }
    }
  }

  return {
    packetId: `pkt_${randomUUID()}`,
    conventions,
    summary: buildSummary(input, {
      facts: candidates.facts.length,
      decisions: candidates.decisions.length,
      tasks: candidates.tasks.length
    }),
    facts: boundedFacts,
    decisions: boundedDecisions,
    tasks: boundedTasks,
    citations: boundedCitations,
    gaps,
    relatedEntities,
    truncation: {
      applied: truncationApplied,
      reason: truncationApplied ? "token_budget" : null,
      estimatedTokens,
      maxTokens: input.budget.maxTokens,
      droppedItems
    }
  };
}
