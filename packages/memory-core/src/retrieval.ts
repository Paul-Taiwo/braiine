import { continuityNow } from "@one-brain/continuity-writes";
import { prisma, type EventResourceDenials } from "@one-brain/db";
import { Prisma } from "@prisma/client";
import type {
  ContextPacketInput,
  DecisionRead,
  FactRead,
  MemoryEventRead,
  SearchInput,
  SearchOutput,
  TaskRead
} from "@one-brain/contracts";

import {
  lexicalScore,
  typedRecencyScore,
  provenanceScore,
  dedupeHits,
  scopeMatches,
  fetchTimeline,
  fetchFactsByIds,
  fetchDecisionsByIds,
  fetchTasksByIds,
  buildBm25Hits,
  buildVectorHits,
  graphTraversalExpand
} from "./scoring.js";
import type { StructuredHit, RetrievalHit } from "./scoring.js";

// Build an OR tsquery from the free-text query: any significant term is a match, ranked
// by ts_rank. (websearch/plainto_tsquery AND their terms, which is too strict for recall.)
// Tokens are stripped to [a-z0-9] so no tsquery operators can be injected.
function orTsQuery(query: string): string | null {
  const tokens = [...new Set(query.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])].slice(0, 24);
  return tokens.length ? tokens.join(" | ") : null;
}

// Index-backed relevance candidates for a table: rows whose search_tsv matches ANY query
// term, ranked by ts_rank. Returns ids; the caller fetches typed rows. Facts additionally
// enforce validity + individual-scope (parity with the recency slice's filters).
async function relevanceIds(
  table: "facts" | "decisions" | "tasks",
  tenantIds: string[],
  orQuery: string,
  actorId: string,
  limit: number,
): Promise<string[]> {
  const visibleToActor = Prisma.sql`AND (scope_type != 'individual' OR scope_id = ${actorId})`;
  const scopeClause =
    table === "facts"
      ? Prisma.sql`AND (valid_from IS NULL OR valid_from <= ${continuityNow()}) AND (valid_until IS NULL OR valid_until > ${continuityNow()}) ${visibleToActor}`
      : Prisma.sql`AND status <> 'archived' ${visibleToActor}`;
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ${Prisma.raw(table)}
    WHERE tenant_id = ANY(${tenantIds}::text[])
      AND search_tsv @@ to_tsquery('english', ${orQuery})
      ${scopeClause}
    ORDER BY ts_rank(search_tsv, to_tsquery('english', ${orQuery})) DESC
    LIMIT ${limit}
  `.catch((err: unknown) => {
    console.error("[memory-core] relevance query failed:", (err as Error).message);
    return [] as Array<{ id: string }>;
  });
  return rows.map((r) => r.id);
}

function dedupeById<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

async function buildStructuredHits(input: SearchInput, denials: EventResourceDenials = {}): Promise<StructuredHit[]> {
  const tenantIds = input.additionalTenantIds?.length
    ? [input.tenantId, ...input.additionalTenantIds]
    : [input.tenantId];
  const tenantFilter = tenantIds.length > 1 ? { in: tenantIds } : input.tenantId;
  const N = Math.max(input.limit * 3, 30);
  const orQuery = orTsQuery(input.query);

  const visibleToActor = { OR: [{ scopeType: { not: "individual" } }, { scopeId: input.actorId }] };
  const factWhere: Prisma.FactWhereInput = {
    tenantId: tenantFilter,
    OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }],
    AND: [
      { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
      visibleToActor
    ]
  };
  const decisionWhere: Prisma.DecisionWhereInput = { tenantId: tenantFilter, status: { not: "archived" }, ...visibleToActor };
  const taskWhere: Prisma.TaskWhereInput = { tenantId: tenantFilter, status: { not: "archived" }, ...visibleToActor };
  const factSelect = { id: true, key: true, valueJson: true, confidence: true, sourceRef: true, updatedAt: true, projectId: true };
  const decisionSelect = { id: true, title: true, rationale: true, sourceRef: true, createdAt: true, projectId: true };
  const taskSelect = { id: true, title: true, status: true, sourceRef: true, updatedAt: true, projectId: true };

  // Candidate set per table = recency slice ∪ relevance slice. The recency slice keeps
  // recent working context; the relevance slice (index-backed tsvector match) surfaces
  // items regardless of age so relevant-but-old items are not lost outside the window.
  const [
    factsRecent, decisionsRecent, tasksRecent,
    factRelIds, decisionRelIds, taskRelIds,
    timeline
  ] = await Promise.all([
    prisma.fact.findMany({ where: factWhere, orderBy: { updatedAt: "desc" }, take: N, select: factSelect }),
    prisma.decision.findMany({ where: decisionWhere, orderBy: { createdAt: "desc" }, take: N, select: decisionSelect }),
    prisma.task.findMany({ where: taskWhere, orderBy: { updatedAt: "desc" }, take: N, select: taskSelect }),
    orQuery ? relevanceIds("facts", tenantIds, orQuery, input.actorId, N) : Promise.resolve([]),
    orQuery ? relevanceIds("decisions", tenantIds, orQuery, input.actorId, N) : Promise.resolve([]),
    orQuery ? relevanceIds("tasks", tenantIds, orQuery, input.actorId, N) : Promise.resolve([]),
    fetchTimeline({ tenantId: input.tenantId, actorId: input.actorId, target: input.query, limit: Math.max(input.limit * 2, 20) }, denials)
  ]);

  const [factsRel, decisionsRel, tasksRel] = await Promise.all([
    factRelIds.length ? prisma.fact.findMany({ where: { ...factWhere, id: { in: factRelIds } }, select: factSelect }) : Promise.resolve([]),
    decisionRelIds.length ? prisma.decision.findMany({ where: { ...decisionWhere, id: { in: decisionRelIds } }, select: decisionSelect }) : Promise.resolve([]),
    taskRelIds.length ? prisma.task.findMany({ where: { ...taskWhere, id: { in: taskRelIds } }, select: taskSelect }) : Promise.resolve([])
  ]);

  const facts = dedupeById([...factsRecent, ...factsRel]);
  const decisions = dedupeById([...decisionsRecent, ...decisionsRel]);
  const tasks = dedupeById([...tasksRecent, ...tasksRel]);

  // Deduplicate facts by key: keep the richest (highest confidence x content length)
  // to prevent a thin shadow fact from beating the real one solely due to recency.
  const factsByKey = new Map<string, (typeof facts)[0]>();
  for (const fact of facts) {
    const existing = factsByKey.get(fact.key);
    if (!existing) {
      factsByKey.set(fact.key, fact);
    } else {
      const score = (f: (typeof facts)[0]) =>
        Number(f.confidence?.toNumber() ?? 0.5) * JSON.stringify(f.valueJson).length;
      if (score(fact) > score(existing)) factsByKey.set(fact.key, fact);
    }
  }
  const dedupedFacts = [...factsByKey.values()];

  const factHits = dedupedFacts.map((fact) => ({
    id: fact.id,
    type: "fact" as const,
    text: `${fact.key} ${JSON.stringify(fact.valueJson)}`,
    citation: `fact://${fact.id}`,
    confidence: Number(fact.confidence?.toNumber() ?? 0.6),
    source: fact.sourceRef ?? "facts",
    updatedAt: fact.updatedAt.toISOString(),
    metadata: {
      channels: [],
      sourceRef: fact.sourceRef ?? null,
      projectId: fact.projectId ?? null
    },
    projectId: fact.projectId ?? null
  }));

  const decisionHits = decisions.map((decision) => ({
    id: decision.id,
    type: "decision" as const,
    text: `${decision.title} ${decision.rationale ?? ""}`.trim(),
    citation: `decision://${decision.id}`,
    confidence: 0.8,
    source: decision.sourceRef ?? "decisions",
    updatedAt: decision.createdAt.toISOString(),
    metadata: { channels: [], sourceRef: decision.sourceRef ?? null, projectId: decision.projectId ?? null },
    projectId: decision.projectId ?? null
  }));

  const taskHits = tasks.map((task) => ({
    id: task.id,
    type: "task" as const,
    text: `${task.title} ${task.status}`.trim(),
    citation: `task://${task.id}`,
    confidence: task.status === "done" ? 0.7 : 0.85,
    source: task.sourceRef ?? "tasks",
    updatedAt: task.updatedAt.toISOString(),
    metadata: { channels: [], sourceRef: task.sourceRef ?? null, projectId: task.projectId ?? null },
    projectId: task.projectId ?? null
  }));

  const eventHits = timeline.events.map((event) => ({
    id: event.id,
    type: "event" as const,
    text: event.text,
    citation: event.citation,
    confidence: 0.7,
    source: "memory_events",
    updatedAt: event.at,
    metadata: { channels: [], sourceRef: event.citation },
    projectId: null
  }));

  return [...factHits, ...decisionHits, ...taskHits, ...eventHits].filter((hit) =>
    scopeMatches(hit.metadata, input.scope, hit.projectId, hit.type)
  );
}

export async function hybridRetrieve(input: SearchInput, denials: EventResourceDenials = {}): Promise<RetrievalHit[]> {
  const [structuredHits, vectorHits, bm25Hits] = await Promise.all([
    buildStructuredHits(input, denials),
    buildVectorHits(input),
    buildBm25Hits(input)
  ]);
  const merged = new Map<string, RetrievalHit>();
  const allowed = (hit: { type: string; id: string }): boolean => {
    const denial = denials[hit.type as keyof EventResourceDenials];
    return !denial?.all && !denial?.ids.includes(hit.id);
  };

  for (const hit of structuredHits) {
    if (!allowed(hit)) continue;
    const key = `${hit.type}:${hit.id}`;
    const structured = lexicalScore(hit.text, input.query);
    const recency = typedRecencyScore(hit.updatedAt, hit.type);
    const provenance = provenanceScore(hit.citation, hit.source);
    const confidence = Math.max(0, Math.min(1, hit.confidence));
    const score = structured * 2 + recency * 0.6 + provenance * 0.4 + confidence * 0.5;

    merged.set(key, {
      id: hit.id, type: hit.type, text: hit.text, citation: hit.citation,
      score, source: hit.source, confidence,
      components: { structured, vector: 0, recency, provenance, confidence },
      metadata: hit.metadata
    });
  }

  for (const hit of vectorHits) {
    if (!allowed(hit)) continue;
    const key = `${hit.type}:${hit.id}`;
    const existing = merged.get(key);

    if (existing) {
      existing.components.vector = Math.max(existing.components.vector, hit.similarity);
      existing.score += hit.similarity * 1.4;
      if (!existing.text && hit.text) existing.text = hit.text;
      continue;
    }

    const recency = typedRecencyScore(
      typeof hit.metadata.updatedAt === "string" ? hit.metadata.updatedAt : undefined,
      hit.type
    );
    const provenance = provenanceScore(hit.citation, String(hit.metadata.sourceRef ?? "unknown"));
    const confidence = Number(hit.metadata.confidence ?? 0.7);
    const structured = lexicalScore(hit.text, input.query);
    const score = structured * 0.8 + hit.similarity * 1.4 + recency * 0.5 + provenance * 0.4 + confidence * 0.4;

    merged.set(key, {
      id: hit.id, type: hit.type, text: hit.text, citation: hit.citation,
      score, source: String(hit.metadata.sourceRef ?? "vector_records"), confidence,
      components: { structured, vector: hit.similarity, recency, provenance, confidence },
      metadata: hit.metadata
    });
  }

  // BM25 boost: if a hit also ranks in BM25, boost its score. Normalize by the actual
  // max rank (ts_rank values are ≪ 1) rather than flooring the divisor at 1.
  const maxBm25 = bm25Hits.length ? Math.max(...bm25Hits.map((h) => h.rank)) : 1;
  for (const bm25 of bm25Hits) {
    if (!allowed(bm25)) continue;
    const key = `${bm25.type}:${bm25.id}`;
    const existing = merged.get(key);
    const bm25Boost = (bm25.rank / (maxBm25 || 1)) * 0.6;
    if (existing) {
      existing.score += bm25Boost;
    } else {
      merged.set(key, {
        id: bm25.id, type: bm25.type, text: bm25.text, citation: bm25.citation,
        score: bm25Boost,
        source: "bm25",
        confidence: 0.5,
        components: { structured: 0, vector: 0, recency: 0, provenance: 0, confidence: 0.5 },
        metadata: bm25.metadata
      });
    }
  }

  const ranked = dedupeHits([...merged.values()].sort((a, b) => b.score - a.score));
  const top = ranked.slice(0, input.limit);

  // Graph traversal expansion: follow edges from top hits to find related nodes
  const traversal = (input as SearchInput & { traversal?: { depth?: number; edgeKinds?: string[]; maxNodes?: number } }).traversal;
  if (traversal && top.length > 0) {
    const depth = traversal.depth ?? 2;
    const seedIds = top.map((h) => h.id);
    const expanded = await graphTraversalExpand(input.tenantId, seedIds, depth, traversal.edgeKinds, traversal.maxNodes ?? 50);

    // Fetch facts for graph-expanded IDs and add to results with proximity score
    if (expanded.length > 0) {
      const expandedFacts = await prisma.fact.findMany({
        where: {
          tenantId: input.tenantId,
          id: { in: expanded.map((e) => e.id) },
          AND: [
            { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
            { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
            { OR: [{ scopeType: { not: "individual" } }, { scopeId: input.actorId }] }
          ]
        },
        select: { id: true, key: true, valueJson: true, sourceRef: true, confidence: true }
      });

      for (const fact of expandedFacts) {
        if (!allowed({ type: "fact", id: fact.id })) continue;
        const key = `fact:${fact.id}`;
        if (!merged.has(key)) {
          const text = `${fact.key}: ${JSON.stringify((fact.valueJson as { value?: unknown })?.value ?? fact.valueJson)}`;
          top.push({
            id: fact.id,
            type: "fact",
            text,
            citation: `fact://${fact.id}`,
            score: 0.3, // graph proximity score
            source: "graph-traversal",
            confidence: fact.confidence?.toNumber() ?? 0.5,
            components: { structured: 0, vector: 0, recency: 0, provenance: 0.3, confidence: 0 },
            metadata: { sourceRef: fact.sourceRef, graphExpanded: true }
          });
        }
      }
    }
  }

  const strongestVectorOnly = ranked.find(
    (hit) => hit.components.vector >= 0.35 && hit.components.structured < 0.5 && !top.some((e) => e.id === hit.id && e.type === hit.type)
  );
  if (strongestVectorOnly && top.length > 0) {
    top[top.length - 1] = strongestVectorOnly;
    top.sort((a, b) => b.score - a.score);
  }

  return top;
}

export async function hybridSearch(input: SearchInput, denials: EventResourceDenials = {}): Promise<SearchOutput> {
  const hits = await hybridRetrieve(input, denials);
  const tenantIds = [input.tenantId, ...(input.additionalTenantIds ?? [])];
  const factIds = hits.filter((hit) => hit.type === "fact").map((hit) => hit.id);
  const decisionIds = hits.filter((hit) => hit.type === "decision").map((hit) => hit.id);
  const [facts, decisions] = await Promise.all([
    factIds.length ? prisma.fact.findMany({ where: { tenantId: { in: tenantIds }, id: { in: factIds } },
      select: { id: true, revision: true } }) : Promise.resolve([]),
    decisionIds.length ? prisma.decision.findMany({ where: { tenantId: { in: tenantIds }, id: { in: decisionIds } },
      select: { id: true, revision: true } }) : Promise.resolve([])
  ]);
  const revisions = new Map([
    ...facts.map((fact) => [`fact:${fact.id}`, fact.revision] as const),
    ...decisions.map((decision) => [`decision:${decision.id}`, decision.revision] as const)
  ]);
  return {
    query: input.query,
    hits: hits.filter((hit) => hit.type !== "fact" && hit.type !== "decision" ||
      revisions.has(`${hit.type}:${hit.id}`)).map((hit) => ({
      id: hit.id,
      type: hit.type,
      ...((hit.type === "fact" || hit.type === "decision")
        ? { revision: revisions.get(`${hit.type}:${hit.id}`) }
        : {}),
      text: hit.text,
      score: Number(hit.score.toFixed(4)),
      citation: hit.citation
    }))
  };
}

export async function compileCandidateSet(input: ContextPacketInput): Promise<{
  facts: FactRead[];
  decisions: DecisionRead[];
  tasks: TaskRead[];
  events: MemoryEventRead[];
}> {
  const hits = await hybridRetrieve({
    tenantId: input.tenantId,
    actorId: input.actorId,
    query: input.task,
    scope: input.scope,
    limit: 60,
    additionalTenantIds: input.additionalTenantIds,
  });

  const factIds = hits.filter((h) => h.type === "fact").map((h) => h.id);
  const decisionIds = hits.filter((h) => h.type === "decision").map((h) => h.id);
  const taskIds = hits.filter((h) => h.type === "task").map((h) => h.id);
  const eventHits = hits.filter((h) => h.type === "event");

  const tenantIds = [input.tenantId, ...(input.additionalTenantIds ?? [])];
  const [facts, decisions, tasks] = await Promise.all([
    fetchFactsByIds(tenantIds, factIds, input.actorId),
    fetchDecisionsByIds(tenantIds, decisionIds),
    fetchTasksByIds(tenantIds, taskIds)
  ]);

  // Preserve ranking order from hybridRetrieve
  const factOrder = new Map(factIds.map((id, i) => [id, i]));
  const decisionOrder = new Map(decisionIds.map((id, i) => [id, i]));
  const taskOrder = new Map(taskIds.map((id, i) => [id, i]));
  facts.sort((a, b) => (factOrder.get(a.id) ?? 0) - (factOrder.get(b.id) ?? 0));
  decisions.sort((a, b) => (decisionOrder.get(a.id) ?? 0) - (decisionOrder.get(b.id) ?? 0));
  tasks.sort((a, b) => (taskOrder.get(a.id) ?? 0) - (taskOrder.get(b.id) ?? 0));

  const events: MemoryEventRead[] = eventHits.slice(0, 10).map((hit) => ({
    id: hit.id,
    tenantId: input.tenantId,
    eventType: "retrieved.event",
    actorId: input.actorId,
    sourceType: "vector_records",
    sourceRef: hit.citation,
    payloadJson: { text: hit.text, score: hit.score },
    idempotencyKey: `retrieved-${hit.id}`,
    createdAt: continuityNow().toISOString()
  }));

  return { facts, decisions, tasks, events };
}
