import { hash } from "./hash.js";
import { FactInput } from "../facts.js";
import { continuityNow } from "../clock.js";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { tagContinuityTransaction } from "./statement-tag.js";

export type ConnectorArtifactChunk = { sourceId: string; chunkText: string;
  embedding: string; metadataJson: string };

export async function upsertVector(tx: Prisma.TransactionClient, input: {
  vectorId: string; tenantId: string; sourceTable: string; sourceId: string;
  chunkText: string; embedding: string; metadataJson: string;
}): Promise<void> {
  await tagContinuityTransaction(tx);
  await tx.$executeRaw`
    INSERT INTO vector_records
      (vector_id, tenant_id, source_table, source_id, chunk_text, embedding, metadata_json)
    VALUES (${input.vectorId}, ${input.tenantId}, ${input.sourceTable}, ${input.sourceId},
      ${input.chunkText}, ${input.embedding}::vector, ${input.metadataJson}::jsonb)
    ON CONFLICT (tenant_id, source_table, source_id)
    DO UPDATE SET chunk_text = EXCLUDED.chunk_text, embedding = EXCLUDED.embedding,
      metadata_json = EXCLUDED.metadata_json
  `;
}

export async function putVector(tx: Prisma.TransactionClient, fact: FactInput, embedding: string): Promise<void> {
  const scope = fact.scope;
  const vectorId = hash([fact.tenantId, "facts", fact.id]);
  const metadata = JSON.stringify({
    scopeType: scope.scopeType, scopeId: scope.scopeId, projectId: scope.projectId ?? null,
    citation: `fact://${fact.id}`, confidence: fact.confidence ?? 0.6,
    category: fact.category ?? null, memoryTier: fact.memoryTier ?? "user",
    sourceRef: fact.sourceRef ?? null, updatedAt: continuityNow().toISOString()
  });
  await upsertVector(tx, { vectorId, tenantId: fact.tenantId, sourceTable: "facts",
    sourceId: fact.id, chunkText: `${fact.key} ${JSON.stringify(fact.valueJson)}`,
    embedding, metadataJson: metadata });
}

export async function writeArtifactChunksInTransaction(tx: Prisma.TransactionClient, input: {
  tenantId: string; artifactId: string; chunks: ConnectorArtifactChunk[];
}): Promise<void> {
  await tagContinuityTransaction(tx);
  const artifact = await tx.artifact.findUniqueOrThrow({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.artifactId } } });
  if (artifact.visibility === "archived") return;
  for (const chunk of input.chunks) {
    const supplied = JSON.parse(chunk.metadataJson) as Record<string, unknown>;
    const metadataJson = JSON.stringify({ ...supplied,
      artifactId: input.artifactId, scopeType: artifact.scopeType, scopeId: artifact.scopeId,
      projectId: artifact.projectId, visibility: artifact.visibility,
      storedBy: artifact.storedBy, citation: `artifact://${input.artifactId}` });
    await upsertVector(tx, {
      vectorId: createHash("sha256").update(`${input.tenantId}:artifacts:${chunk.sourceId}`).digest("hex"),
      tenantId: input.tenantId, sourceTable: "artifacts", sourceId: chunk.sourceId,
      chunkText: chunk.chunkText, embedding: chunk.embedding, metadataJson
    });
  }
  await tx.$executeRaw`
    DELETE FROM vector_records
    WHERE tenant_id = ${input.tenantId}
      AND source_table = 'artifacts'
      AND source_id LIKE ${`${input.artifactId}:chunk:%`}
      AND (regexp_replace(source_id, '^.*:chunk:', ''))::int >= ${input.chunks.length}
  `;
  await tx.artifact.update({ where: { tenantId_id: {
    tenantId: input.tenantId, id: input.artifactId } },
    data: { vectorized: true, chunkCount: input.chunks.length,
      updatedAt: continuityNow() } });
}
