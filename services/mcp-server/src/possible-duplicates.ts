import { continuityNow } from "@one-brain/continuity-writes";
import type { SharedScope } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";

export async function readPossibleDuplicates(input: {
  tenantId: string; actorId: string; scope: SharedScope; limit: number;
  deniedFactIds: string[]; denyAllFacts: boolean; sharedOnly?: boolean;
}): Promise<Array<{ id: string; factCitation: string; candidateCitation: string;
  similarity: number; detectedAt: string }>> {
  if (input.denyAllFacts) return [];
  const scopes = [{ scopeType: input.scope.scopeType, scopeId: input.scope.scopeId,
    projectId: input.scope.projectId ?? null }];
  if (!input.sharedOnly && input.scope.scopeType !== "individual") {
    scopes.push({ scopeType: "individual", scopeId: input.actorId, projectId: null });
  }
  const rows = await prisma.factPossibleDuplicate.findMany({ where: {
    tenantId: input.tenantId, status: "open", OR: scopes
  }, orderBy: [{ detectedAt: "desc" }, { id: "asc" }], take: input.limit * 4 });
  const denied = new Set(input.deniedFactIds);
  const candidates = rows.filter((row) => !denied.has(row.factId)
    && !denied.has(row.candidateFactId));
  if (candidates.length === 0) return [];
  const ids = [...new Set(candidates.flatMap((row) => [row.factId, row.candidateFactId]))];
  const now = continuityNow();
  const facts = await prisma.fact.findMany({ where: { tenantId: input.tenantId,
    id: { in: ids }, archivedAt: null,
    AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
      { OR: [{ validUntil: null }, { validUntil: { gt: now } }] }] },
  select: { id: true, scopeType: true, scopeId: true, projectId: true } });
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  return candidates.filter((row) => {
    const first = byId.get(row.factId);
    const second = byId.get(row.candidateFactId);
    return first && second && first.scopeType === row.scopeType
      && first.scopeId === row.scopeId && first.projectId === row.projectId
      && second.scopeType === row.scopeType && second.scopeId === row.scopeId
      && second.projectId === row.projectId;
  }).slice(0, input.limit).map((row) => ({ id: row.id,
    factCitation: `fact://${row.factId}`,
    candidateCitation: `fact://${row.candidateFactId}`,
    similarity: row.similarity, detectedAt: row.detectedAt.toISOString() }));
}
