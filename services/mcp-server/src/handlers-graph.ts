import { continuityNow } from "@one-brain/continuity-writes";
import { createHash } from "node:crypto";
import { z } from "zod";
import { SharedScopeSchema, type Claims } from "@one-brain/contracts";
import { hybridRetrieve } from "@one-brain/memory-core";
import { ensureTenant, prisma, toJson } from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { coerceScope } from "./helpers.js";
import { additionalReadTenantIds } from "./access.js";
import { enforceWritePermission } from "./policy.js";

export function buildGraphHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_upsert_entity": async (input) => {
      const schema = z.object({
        tenantId: z.string(),
        id: z.string(),
        entityType: z.enum(["file", "function", "pr", "adr", "package", "service"]),
        name: z.string(),
        attrs: z.record(z.string(), z.unknown()).default({}),
        scope: SharedScopeSchema.optional()
      });
      const safe = schema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safe.tenantId, claims, safe.scope);
      await ensureTenant(safe.tenantId);
      const updated = await prisma.entity.updateMany({
        where: { id: safe.id, tenantId: safe.tenantId },
        data: { entityType: safe.entityType, name: safe.name, attrsJson: toJson(safe.attrs) }
      });
      if (updated.count === 0) {
        await prisma.entity.create({
          data: {
            id: safe.id,
            tenantId: safe.tenantId,
            entityType: safe.entityType,
            name: safe.name,
            attrsJson: toJson(safe.attrs)
          }
        });
      }
      return { ok: true, id: safe.id };
    },

    "brain_upsert_edge": async (input) => {
      const schema = z.object({
        tenantId: z.string(),
        fromId: z.string(),
        fromType: z.string(),
        toId: z.string(),
        toType: z.string(),
        edgeKind: z.string(),
        weight: z.number().min(0).max(1).default(1.0),
        meta: z.record(z.string(), z.unknown()).default({})
      });
      const safe = schema.parse(input);
      enforceWritePermission(safe.tenantId, claims);
      await ensureTenant(safe.tenantId);
      const id = `edge_${createHash("sha256")
        .update(`${safe.tenantId}:${safe.fromId}:${safe.toId}:${safe.edgeKind}`)
        .digest("hex")
        .slice(0, 16)}`;
      await prisma.entityEdge.upsert({
        where: { id },
        create: {
          id,
          tenantId: safe.tenantId,
          fromId: safe.fromId,
          fromType: safe.fromType,
          toId: safe.toId,
          toType: safe.toType,
          edgeKind: safe.edgeKind,
          weight: safe.weight,
          metaJson: toJson(safe.meta)
        },
        update: {
          weight: safe.weight,
          metaJson: toJson(safe.meta)
        }
      });
      return { ok: true, id };
    },

    "brain_graph_search": async (input) => {
      const schema = z.object({
        tenantId: z.string(),
        actorId: z.string(),
        query: z.string(),
        scope: z.object({
          projectId: z.string().optional(),
          channels: z.array(z.string()).default([])
        }).default({ channels: [] }),
        depth: z.number().int().min(1).max(4).default(2),
        edgeKinds: z.array(z.string()).optional(),
        limit: z.number().int().min(1).max(50).default(10)
      });
      const safe = schema.parse(coerceScope(input, claims.sub));

      // 1. Semantic search — delegate to hybridRetrieve (proper vector similarity)
      const additionalTenantIds = await additionalReadTenantIds(claims, safe.tenantId);
      const semanticRaw = await hybridRetrieve({
        tenantId: safe.tenantId,
        actorId: safe.actorId,
        query: safe.query,
        scope: safe.scope,
        limit: safe.limit,
        additionalTenantIds
      });
      const semanticHits = semanticRaw
        .filter((h) => h.type === "fact")
        .map((h) => ({ id: h.id, key: h.text.split(":")[0] ?? h.id, value: h.text, similarity: h.score ?? 0 }));

      // 2. BM25 search
      const bm25Hits = await prisma.$queryRaw<Array<{
        id: string; key: string; value: string; rank: number;
      }>>`
        SELECT
          id,
          key,
          value_json->>'value' AS value,
          ts_rank(search_tsv, plainto_tsquery('english', ${safe.query})) AS rank
        FROM facts
        WHERE tenant_id = ${safe.tenantId}
          AND (valid_from IS NULL OR valid_from <= ${continuityNow()})
          AND (valid_until IS NULL OR valid_until > ${continuityNow()})
          AND search_tsv @@ plainto_tsquery('english', ${safe.query})
          AND (${safe.scope.projectId ?? null}::text IS NULL OR project_id = ${safe.scope.projectId ?? null})
          AND (scope_type != 'individual' OR scope_id = ${safe.actorId})
        ORDER BY rank DESC
        LIMIT ${safe.limit}
      `;

      // 3. Graph traversal — BFS from seed IDs up to `depth` hops
      const seedIds = [...new Set([
        ...semanticHits.map((h) => h.id),
        ...bm25Hits.map((h) => h.id)
      ])];

      const traversed = new Map<string, { id: string; nodeType: string; hops: number }>();
      let frontier = seedIds.map((id) => ({ id, nodeType: "fact", hops: 0 }));

      for (let hop = 0; hop < safe.depth && frontier.length > 0; hop++) {
        const ids = frontier.map((n) => n.id);
        const edges = await prisma.entityEdge.findMany({
          where: {
            tenantId: safe.tenantId,
            OR: [{ fromId: { in: ids } }, { toId: { in: ids } }],
            ...(safe.edgeKinds?.length ? { edgeKind: { in: safe.edgeKinds } } : {})
          },
          select: { fromId: true, fromType: true, toId: true, toType: true, edgeKind: true },
          take: 200
        });
        // remap to snake_case expected below
        const edgesMapped = edges.map((e) => ({ from_id: e.fromId, from_type: e.fromType, to_id: e.toId, to_type: e.toType, edge_kind: e.edgeKind }));

        const nextFrontier: typeof frontier = [];
        for (const edge of edgesMapped) {
          const neighbor = ids.includes(edge.from_id)
            ? { id: edge.to_id, nodeType: edge.to_type }
            : { id: edge.from_id, nodeType: edge.from_type };

          if (!traversed.has(neighbor.id) && !seedIds.includes(neighbor.id)) {
            traversed.set(neighbor.id, { ...neighbor, hops: hop + 1 });
            nextFrontier.push({ ...neighbor, hops: hop + 1 });
          }
        }
        frontier = nextFrontier;
      }

      // 4. Merge + score: semantic 0.5, bm25 0.3, graph proximity 0.2
      const scoreMap = new Map<string, number>();
      semanticHits.forEach((h, i) => {
        scoreMap.set(h.id, (scoreMap.get(h.id) ?? 0) + 0.5 * (1 - i / semanticHits.length));
      });
      bm25Hits.forEach((h, i) => {
        scoreMap.set(h.id, (scoreMap.get(h.id) ?? 0) + 0.3 * (1 - i / bm25Hits.length));
      });
      traversed.forEach((node) => {
        const proximityScore = 0.2 * (1 / (node.hops + 1));
        scoreMap.set(node.id, (scoreMap.get(node.id) ?? 0) + proximityScore);
      });

      const allIds = [...scoreMap.keys()].sort((a, b) => (scoreMap.get(b) ?? 0) - (scoreMap.get(a) ?? 0)).slice(0, safe.limit);

      // Fetch full records for top results. The same isolation guards as the BM25
      // query must apply here: graph traversal can surface neighbour ids that point
      // at another actor's individual-scoped or expired facts.
      const facts = await prisma.fact.findMany({
        where: {
          id: { in: allIds },
          tenantId: safe.tenantId,
          AND: [
            { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
            { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
            { OR: [{ scopeType: { not: "individual" } }, { scopeId: safe.actorId }] }
          ]
        },
        select: { id: true, key: true, valueJson: true, confidence: true, validFrom: true, validUntil: true }
      });

      return {
        query: safe.query,
        hits: facts.map((f) => ({
          id: f.id,
          key: f.key,
          value: (f.valueJson as Record<string, unknown>)?.value ?? f.valueJson,
          confidence: f.confidence ? Number(f.confidence) : null,
          validFrom: f.validFrom?.toISOString() ?? null,
          validUntil: f.validUntil?.toISOString() ?? null,
          score: scoreMap.get(f.id) ?? 0,
          via: traversed.has(f.id) ? `graph:${traversed.get(f.id)!.hops}hop` : "direct"
        })).sort((a, b) => b.score - a.score)
      };
    }
  };
}
