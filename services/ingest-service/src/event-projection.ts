import type { Prisma } from "@prisma/client";
import { continuityNow } from "@one-brain/continuity-writes";
import { embedText, toVectorLiteral } from "@one-brain/embeddings";
import { prisma } from "./db.js";

const FACT_SIMILARITY_SUPERSEDE = 0.92;

export async function findSimilarFact(params: {
  tenantId: string;
  key: string;
  valueJson: Record<string, unknown>;
  projectId?: string | null;
  scopeType: "individual" | "org";
  scopeId: string;
  confidence?: number | null;
  db?: Prisma.TransactionClient;
  queryVector?: string;
}): Promise<{ id: string; similarity: number } | null> {
  const db = params.db ?? prisma;
  const queryVector = params.queryVector ?? toVectorLiteral(await embedText(`${params.key} ${JSON.stringify(params.valueJson)}`));
  const projectId = params.projectId ?? null;

  const exactKeyMatch = await db.fact.findFirst({
    where: {
      tenantId: params.tenantId,
      key: params.key,
      projectId,
      scopeType: params.scopeType,
      scopeId: params.scopeId,
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
        ...(params.confidence != null
          ? [{ OR: [{ confidence: null }, { confidence: { lte: Number(params.confidence) } }] }]
          : [])
      ]
    },
    select: { id: true },
    orderBy: { createdAt: "desc" }
  });
  if (exactKeyMatch) return { id: exactKeyMatch.id, similarity: 1.0 };

  const rows = await db.$queryRaw<Array<{ sourceId: string; similarity: number }>>`
    SELECT
      source_id AS "sourceId",
      1 - (embedding <=> ${queryVector}::vector) AS similarity
    FROM vector_records vr
    JOIN facts f ON f.tenant_id = vr.tenant_id AND f.id = vr.source_id
    WHERE vr.tenant_id = ${params.tenantId}
      AND vr.source_table = 'facts'
      AND vr.embedding IS NOT NULL
      AND f.scope_type = ${params.scopeType}
      AND f.scope_id = ${params.scopeId}
      AND f.project_id IS NOT DISTINCT FROM ${projectId}::text
      AND (f.valid_from IS NULL OR f.valid_from <= now())
      AND (f.valid_until IS NULL OR f.valid_until > now())
    ORDER BY vr.embedding <=> ${queryVector}::vector
    LIMIT 1
  `;

  const best = rows[0];
  if (!best) return null;
  const sim = Number(best.similarity);
  if (!Number.isFinite(sim) || sim < FACT_SIMILARITY_SUPERSEDE) return null;
  return { id: best.sourceId, similarity: sim };
}
