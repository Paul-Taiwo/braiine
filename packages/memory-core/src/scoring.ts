import { continuityNow } from "@one-brain/continuity-writes";
import { embedQueryText, toVectorLiteral, tokenize } from "@one-brain/embeddings";
import { ErrorCodes } from "@one-brain/contracts";
import { eventResourceAclSql, eventResourceVisibilitySql, prisma, type EventResourceDenials } from "@one-brain/db";
import type {
  DecisionRead,
  FactRead,
  SearchInput,
  TaskRead,
  TimelineInput,
  TimelineOutput
} from "@one-brain/contracts";

export class MemoryError extends Error {
  constructor(public code: (typeof ErrorCodes)[number], message: string) {
    super(message);
    this.name = "MemoryError";
  }
}

export type ScopeFilter = {
  projectId?: string;
  channels: string[];
};

export type StructuredHit = {
  id: string;
  type: "fact" | "decision" | "task" | "event";
  text: string;
  citation: string;
  confidence: number;
  source: string;
  updatedAt?: string;
  metadata: Record<string, unknown>;
  projectId?: string | null;
};

export type VectorHit = {
  id: string;
  type: StructuredHit["type"];
  text: string;
  citation: string;
  similarity: number;
  metadata: Record<string, unknown>;
};

export type RetrievalHit = {
  id: string;
  type: StructuredHit["type"];
  text: string;
  citation: string;
  score: number;
  source: string;
  confidence: number;
  components: {
    structured: number;
    vector: number;
    recency: number;
    provenance: number;
    confidence: number;
  };
  metadata: Record<string, unknown>;
};

const COMMON_WORDS = new Set([
  "a", "about", "after", "again", "all", "also", "an", "and", "any", "are", "as", "at", "be", "because", "been", "before",
  "being", "between", "both", "but", "by", "can", "could", "did", "do", "does", "during", "each", "few", "for", "from",
  "get", "gets", "got", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "just", "me", "more",
  "most", "my", "no", "not", "now", "of", "on", "only", "or", "other", "our", "out", "over", "own", "same", "should",
  "so", "some", "such", "than", "that", "the", "their", "them", "then", "there", "these", "they", "this", "to", "too",
  "under", "up", "us", "very", "was", "we", "were", "what", "when", "where", "which", "who", "whom", "why", "will",
  "with", "would", "you", "your"
]);

export function lexicalScore(text: string, query: string): number {
  const textTokens = new Set(tokenize(text));
  const queryTokens = tokenize(query).filter((token) => !COMMON_WORDS.has(token));
  if (queryTokens.length === 0) return 0;
  const overlap = queryTokens.filter((token) => textTokens.has(token)).length;
  return overlap / queryTokens.length;
}

const WORD_MATCH_WEIGHT = 0.5;
const RECENCY_TIEBREAK_WEIGHT = 0.1;

export function relevanceScore(
  components: { structured: number; vector: number; recency: number },
  strongestVector: number
): number {
  const meaning = strongestVector > 0 ? Math.max(components.vector, 0) / strongestVector : 0;
  return (meaning + components.structured * WORD_MATCH_WEIGHT) * (1 + components.recency * RECENCY_TIEBREAK_WEIGHT);
}

function toTimestamp(value?: string): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

const RECENCY_HALF_LIFE_DAYS: Record<StructuredHit["type"], number> = {
  task: 7,
  decision: 60,
  fact: 30,
  event: 14
};

const RECENCY_BOOST: Record<StructuredHit["type"], number> = {
  task: 1.5,
  decision: 0.9,
  fact: 1,
  event: 0.8
};

export function typedRecencyScore(updatedAt: string | undefined, type: StructuredHit["type"]): number {
  const at = toTimestamp(updatedAt);
  if (!at) return 0.25;
  const halfLifeDays = RECENCY_HALF_LIFE_DAYS[type];
  const ageDays = Math.max(continuityNow().getTime() - at, 0) / (1000 * 60 * 60 * 24);
  const raw = Math.exp((-ageDays * Math.LN2) / halfLifeDays);
  return Number((raw * RECENCY_BOOST[type]).toFixed(4));
}

export function provenanceScore(citation: string, source: string): number {
  if (citation.startsWith("event://")) return 0.7;
  if (source && source !== "unknown") return 1;
  return 0.5;
}

function normalizeChannels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((e): e is string => typeof e === "string");
}

function semanticDedupeKey(hit: RetrievalHit): string {
  const normalizedText = hit.text.toLowerCase().replace(/\s+/g, " ").trim();
  if (hit.type === "task" || hit.type === "decision") {
    return `${hit.type}|${normalizedText}`;
  }
  return `${hit.type}|${hit.citation}|${normalizedText}`;
}

export function dedupeHits(hits: RetrievalHit[]): RetrievalHit[] {
  const seen = new Set<string>();
  const output: RetrievalHit[] = [];

  for (const hit of hits) {
    const dedupeKey = semanticDedupeKey(hit);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    output.push(hit);
  }

  return output;
}

export function scopeMatches(
  metadata: Record<string, unknown>,
  scope: ScopeFilter,
  projectIdHint?: string | null,
  hitType: StructuredHit["type"] = "event"
): boolean {
  if (scope.projectId) {
    const metaProjectId = metadata.projectId;
    const candidateProjectId = typeof metaProjectId === "string" ? metaProjectId : projectIdHint ?? null;
    if (candidateProjectId === null && hitType === "fact") {
      return false;
    }
    if (candidateProjectId !== null && candidateProjectId !== scope.projectId) {
      return false;
    }
  }
  if (scope.channels.length > 0) {
    const candidateChannels = normalizeChannels(metadata.channels);
    if (candidateChannels.length === 0) {
      return false;
    }
    if (!candidateChannels.some((ch) => scope.channels.includes(ch))) {
      return false;
    }
  }
  return true;
}

export function escapeLikePattern(raw: string): string {
  // Escape PostgreSQL LIKE/ILIKE metacharacters so user input is treated as literal text.
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function tenantWhere(tenantId: string | string[]): string | { in: string[] } {
  return Array.isArray(tenantId) ? { in: tenantId } : tenantId;
}

export async function fetchFactsByIds(tenantId: string | string[], ids: string[], actorId?: string): Promise<FactRead[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.fact.findMany({
    where: {
      tenantId: tenantWhere(tenantId), id: { in: ids },
      OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }],
      // Scope isolation: individual facts only visible to their owner
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
        {
          OR: [
            { scopeType: { not: "individual" } },
            ...(actorId ? [{ scopeId: actorId }] : [])
          ]
        }
      ]
    },
    select: { id: true, tenantId: true, key: true, valueJson: true, confidence: true, sourceRef: true, createdAt: true, updatedAt: true }
  });
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenantId,
    key: r.key,
    valueJson: r.valueJson as Record<string, unknown>,
    confidence: r.confidence?.toNumber() ?? null,
    sourceRef: r.sourceRef,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString()
  }));
}

export async function fetchDecisionsByIds(tenantId: string | string[], ids: string[]): Promise<DecisionRead[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.decision.findMany({
    where: { tenantId: tenantWhere(tenantId), id: { in: ids } },
    select: { id: true, tenantId: true, title: true, rationale: true, status: true, sourceRef: true, createdAt: true }
  });
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenantId,
    title: r.title,
    rationale: r.rationale,
    status: r.status,
    sourceRef: r.sourceRef,
    createdAt: r.createdAt.toISOString()
  }));
}

export async function fetchTasksByIds(tenantId: string | string[], ids: string[]): Promise<TaskRead[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.task.findMany({
    where: { tenantId: tenantWhere(tenantId), id: { in: ids } },
    select: { id: true, tenantId: true, title: true, status: true, sourceRef: true, dueAt: true, createdAt: true, updatedAt: true }
  });
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenantId,
    title: r.title,
    status: r.status,
    sourceRef: r.sourceRef,
    dueAt: r.dueAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString()
  }));
}

// BM25 via Postgres full-text search
export async function buildBm25Hits(input: SearchInput): Promise<Array<{ id: string; type: StructuredHit["type"]; text: string; citation: string; rank: number; metadata: Record<string, unknown> }>> {
  const { query, scope } = input;
  const projectId = scope.projectId ?? null;
  const tenantIds = [input.tenantId, ...(input.additionalTenantIds ?? [])];

  const rows = await prisma.$queryRaw<Array<{ id: string; type: string; text: string; rank: number; metadataJson: Record<string, unknown> | null }>>`
    SELECT f.id, 'fact' AS type,
           f.key || ': ' || (f.value_json->>'value') AS text,
           ts_rank(to_tsvector('english', f.key || ' ' || COALESCE(f.value_json->>'value', '')), websearch_to_tsquery('english', ${query})) AS rank,
           vr.metadata_json AS "metadataJson"
    FROM facts f
    LEFT JOIN vector_records vr
      ON vr.tenant_id = f.tenant_id AND vr.source_table = 'facts' AND vr.source_id = f.id
    WHERE f.tenant_id = ANY(${tenantIds}::text[])
      AND (${projectId}::text IS NULL OR f.project_id = ${projectId})
      AND (f.valid_from IS NULL OR f.valid_from <= ${continuityNow()})
      AND (f.valid_until IS NULL OR f.valid_until > ${continuityNow()})
      AND (f.scope_type != 'individual' OR f.scope_id = ${input.actorId})
      AND to_tsvector('english', f.key || ' ' || COALESCE(f.value_json->>'value', '')) @@ websearch_to_tsquery('english', ${query})
    ORDER BY rank DESC
    LIMIT 10
  `.catch((err: unknown) => {
    console.error("[memory-core] bm25 query failed:", (err as Error).message);
    return [] as Array<{ id: string; type: string; text: string; rank: number; metadataJson: Record<string, unknown> | null }>;
  });

  return rows
    .map((r) => ({
      id: r.id,
      type: r.type as StructuredHit["type"],
      text: r.text,
      citation: `fact://${r.id}`,
      rank: Number(r.rank),
      metadata: r.metadataJson ?? {}
    }))
    .filter((hit) => scopeMatches(hit.metadata, scope, projectId, hit.type));
}

// Graph traversal: expand result set by following EntityEdge outbound/inbound up to depth hops
export async function graphTraversalExpand(
  tenantId: string,
  seedIds: string[],
  depth: number,
  edgeKinds?: string[],
  maxNodes = 50
): Promise<Array<{ id: string; fromType: string; toType: string; edgeKind: string }>> {
  if (seedIds.length === 0 || depth === 0) return [];

  const visited = new Set(seedIds);
  const results: Array<{ id: string; fromType: string; toType: string; edgeKind: string }> = [];
  let frontier = [...seedIds];

  for (let hop = 0; hop < depth && frontier.length > 0 && results.length < maxNodes; hop++) {
    const edges = await prisma.entityEdge.findMany({
      where: {
        tenantId,
        OR: [
          { fromId: { in: frontier } },
          { toId: { in: frontier } }
        ],
        ...(edgeKinds && edgeKinds.length > 0 ? { edgeKind: { in: edgeKinds } } : {})
      },
      select: { fromId: true, toId: true, fromType: true, toType: true, edgeKind: true },
      take: maxNodes - results.length
    });

    const nextFrontier: string[] = [];
    for (const edge of edges) {
      const neighbor = frontier.includes(edge.fromId) ? edge.toId : edge.fromId;
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        nextFrontier.push(neighbor);
        results.push({ id: neighbor, fromType: edge.fromType, toType: edge.toType, edgeKind: edge.edgeKind });
      }
    }
    frontier = nextFrontier;
  }

  return results;
}

// fetchTimeline stays as $queryRaw — it needs COALESCE + ILIKE across JSON and scope_id,
// which is awkward to express with Prisma's typed query builder.
export async function fetchTimeline(input: TimelineInput, denials: EventResourceDenials = {}): Promise<TimelineOutput> {
  const pattern = `%${escapeLikePattern(input.target)}%`;
  // OR-tsquery over the target words → matches the GIN-indexed search_tsv (event_type +
  // payload summary/label/text/title). Replaces the old payload_json::text ILIKE full
  // scan. Tokens are stripped to [a-z0-9] so no tsquery operators can be injected.
  const tokens = [...new Set(input.target.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])].slice(0, 24);
  const orTerms = tokens.length ? tokens.join(" | ") : null;
  const rows = await prisma.$queryRaw<Array<{ id: string; type: string; at: string; text: string; citation: string; actorId: string | null }>>`
    SELECT
      id,
      event_type AS type,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
      COALESCE(
        payload_json->>'summary',
        payload_json->>'label',
        payload_json->>'text',
        payload_json->>'title',
        event_type
      ) AS text,
      CONCAT('event://', id) AS citation,
      actor_id AS "actorId"
    FROM event_log
    WHERE tenant_id = ${input.tenantId}
      AND event_type NOT LIKE 'tool_call.%'
      AND (scope_type != 'individual' OR scope_id = ${input.actorId})
      ${eventResourceAclSql(denials)}
      ${eventResourceVisibilitySql(input.actorId)}
      AND (
        (${orTerms}::text IS NOT NULL AND search_tsv @@ to_tsquery('english', ${orTerms}))
        OR scope_id ILIKE ${pattern} ESCAPE '\\'
      )
    ORDER BY created_at DESC
    LIMIT ${input.limit}
  `;
  return { target: input.target, events: rows };
}

// buildVectorHits must stay as $queryRaw — uses the pgvector <=> cosine distance operator.
export async function buildVectorHits(input: SearchInput): Promise<VectorHit[]> {
  const rawVector = await embedQueryText(input.query);
  // A degenerate (all-zero) query vector makes pgvector's cosine distance NaN, which
  // poisons every downstream similarity and the score comparator. Skip vector search.
  if (!rawVector.some((v) => v !== 0)) return [];
  const queryVector = toVectorLiteral(rawVector);
  const limit = Math.max(input.limit * 3, 40);
  const tenantIds = [input.tenantId, ...(input.additionalTenantIds ?? [])];

  const rows = await prisma.$queryRaw<Array<{
    sourceTable: string;
    sourceId: string;
    chunkText: string;
    metadataJson: Record<string, unknown>;
    similarity: number;
  }>>`
    SELECT
      source_table AS "sourceTable",
      source_id    AS "sourceId",
      chunk_text   AS "chunkText",
      metadata_json AS "metadataJson",
      1 - (embedding <=> ${queryVector}::vector) AS similarity
    FROM vector_records
    WHERE tenant_id = ANY(${tenantIds}::text[])
      AND embedding IS NOT NULL
    ORDER BY embedding <=> ${queryVector}::vector
    LIMIT ${limit}
  `;

  const hits = rows
    .map((row) => {
      const metadata = row.metadataJson ?? {};
      const type =
        row.sourceTable === "facts" ? "fact"
        : row.sourceTable === "decisions" ? "decision"
        : row.sourceTable === "tasks" ? "task"
        : "event";

      return {
        id: row.sourceId,
        type,
        text: row.chunkText,
        citation:
          typeof metadata.citation === "string"
            ? metadata.citation
            : `${row.sourceTable.replace(/s$/, "")}://${row.sourceId}`,
        similarity: (() => {
          const sim = Number(row.similarity ?? 0);
          return Number.isFinite(sim) ? sim : 0;
        })(),
        metadata
      } as VectorHit;
    })
    .filter((hit) => scopeMatches(hit.metadata, input.scope, undefined, hit.type));

  const idsOf = (type: VectorHit["type"]) => hits.filter((h) => h.type === type).map((h) => h.id);
  const [factIds, decisionIds, taskIds] = [idsOf("fact"), idsOf("decision"), idsOf("task")];
  const now = continuityNow();
  const visibleToActor = { OR: [{ scopeType: { not: "individual" } }, { scopeId: input.actorId }] };
  const select = { id: true };
  const [facts, decisions, tasks] = await Promise.all([
    factIds.length ? prisma.fact.findMany({ where: {
      id: { in: factIds }, tenantId: { in: tenantIds },
      AND: [
        visibleToActor,
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }
      ]
    }, select }) : Promise.resolve([]),
    decisionIds.length ? prisma.decision.findMany({ where: {
      id: { in: decisionIds }, tenantId: { in: tenantIds }, status: { not: "archived" }, ...visibleToActor
    }, select }) : Promise.resolve([]),
    taskIds.length ? prisma.task.findMany({ where: {
      id: { in: taskIds }, tenantId: { in: tenantIds }, status: { not: "archived" }, ...visibleToActor
    }, select }) : Promise.resolve([])
  ]);
  const visible = new Set([
    ...facts.map((r) => `fact:${r.id}`),
    ...decisions.map((r) => `decision:${r.id}`),
    ...tasks.map((r) => `task:${r.id}`)
  ]);
  return hits.filter((h) => h.type === "event" || visible.has(`${h.type}:${h.id}`));
}
