import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import type { ConnectorAdapter, ConnectorCredentials } from "@one-brain/connectors";
import { createArtifact, indexArtifactChunks } from "./artifact.js";
import { extractFromText, type ExtractedItemSets, type IngestTextFormat } from "./ingest.js";
import { upsertFact } from "./writes.js";
import { upsertDecision, upsertTask } from "./db.js";

export const CONNECTOR_FACT_CONFIDENCE_CAP = 0.6;
const CONNECTOR_SCOPE = { scopeType: "org" as const, scopeId: "system" };

export interface SyncResult {
  runId: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
}

type Extractor = (text: string, format: IngestTextFormat) => Promise<ExtractedItemSets>;

export async function runSyncRoot(args: {
  adapter: ConnectorAdapter;
  credentials: ConnectorCredentials;
  connection: { id: string; tenantId: string; kind: string };
  root: { id: string; externalId: string; title: string; extractFacts: boolean; folderId: string | null };
  runKind: "initial" | "webhook" | "reconcile" | "manual";
  extract?: Extractor;
}): Promise<SyncResult> {
  const { adapter, credentials, connection, root, runKind } = args;
  const extract: Extractor = args.extract ?? extractFromText;
  const tenantId = connection.tenantId;
  const runId = `run_${randomUUID()}`;

  await prisma.syncRun.create({
    data: { id: runId, tenantId, connectionId: connection.id, syncRootId: root.id, kind: runKind }
  });

  const counts = { created: 0, updated: 0, deleted: 0, skipped: 0 };

  try {
    let folderId = root.folderId;
    if (!folderId) {
      folderId = `fold_${randomUUID().slice(0, 12)}`;
      await prisma.knowledgeFolder.create({
        data: {
          id: folderId,
          tenantId,
          name: root.title,
          folderKind: "connector",
          scopeType: "org",
          scopeId: "system",
          createdBy: `connection:${connection.id}`,
          importedAt: new Date()
        }
      });
      await prisma.syncRoot.update({ where: { id: root.id }, data: { folderId } });
    }

    const units = await adapter.fetchTree(credentials, root.externalId);
    const seen = new Set(units.map((u) => u.externalId));

    const existing = await prisma.syncedDocument.findMany({ where: { syncRootId: root.id, deletedAt: null } });
    const byExternalId = new Map(existing.map((d) => [d.externalId, d]));

    for (const unit of units) {
      const known = byExternalId.get(unit.externalId);
      if (known && known.externalRevision === unit.revision) {
        counts.skipped += 1;
        continue;
      }

      const doc = await adapter.fetchContent(credentials, unit);
      const sourceRef = `source://${connection.kind}/${unit.externalId}`;

      if (!known) {
        const artifactId = `art_sync_${createHash("sha256").update(`${root.id}:${unit.externalId}`).digest("hex").slice(0, 16)}`;
        await createArtifact({
          id: artifactId,
          tenantId,
          name: doc.title,
          artifactType: "doc",
          mimeType: "text/markdown",
          content: doc.markdown,
          visibility: "org",
          scope: CONNECTOR_SCOPE,
          storedBy: `connection:${connection.id}`,
          folderId
        });
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: artifactId } },
          data: { parsedMeta: { sourceRef, externalUrl: doc.url ?? null, connectionId: connection.id } }
        });
        await prisma.syncedDocument.create({
          data: {
            id: `sdoc_${randomUUID().slice(0, 12)}`,
            tenantId,
            syncRootId: root.id,
            externalId: unit.externalId,
            externalRevision: unit.revision,
            externalUrl: doc.url ?? null,
            artifactId
          }
        });
        counts.created += 1;
      } else {
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: known.artifactId } },
          data: { name: doc.title, description: doc.markdown.slice(0, 200) }
        });
        const chunkCount = await indexArtifactChunks({ artifactId: known.artifactId, tenantId, content: doc.markdown });
        await prisma.artifact.update({
          where: { tenantId_id: { tenantId, id: known.artifactId } },
          data: { vectorized: true, chunkCount, sizeBytes: Buffer.byteLength(doc.markdown, "utf-8") }
        });
        await prisma.syncedDocument.update({
          where: { id: known.id },
          data: { externalRevision: unit.revision, externalUrl: doc.url ?? null, syncedAt: new Date() }
        });
        counts.updated += 1;
      }

      if (root.extractFacts) {
        await extractCapped(extract, doc.markdown, tenantId, connection.id, sourceRef);
      }
    }

    for (const stale of existing) {
      if (seen.has(stale.externalId)) continue;
      await prisma.vectorRecord.deleteMany({
        where: { tenantId, sourceTable: "artifacts", sourceId: { startsWith: stale.artifactId } }
      });
      await prisma.artifact.deleteMany({ where: { tenantId, id: stale.artifactId } });
      await prisma.syncedDocument.update({ where: { id: stale.id }, data: { deletedAt: new Date() } });
      counts.deleted += 1;
    }

    await prisma.syncRoot.update({ where: { id: root.id }, data: { lastSyncedAt: new Date() } });
    await prisma.syncRun.update({
      where: { id: runId },
      data: {
        status: "done",
        finishedAt: new Date(),
        createdCount: counts.created,
        updatedCount: counts.updated,
        deletedCount: counts.deleted,
        skippedCount: counts.skipped
      }
    });
  } catch (err) {
    await prisma.syncRun.update({
      where: { id: runId },
      data: { status: "failed", finishedAt: new Date(), errorMessage: String((err as Error).message).slice(0, 500) }
    });
    throw err;
  }

  return { runId, ...counts };
}

async function extractCapped(
  extract: Extractor,
  markdown: string,
  tenantId: string,
  connectionId: string,
  sourceRef: string
): Promise<void> {
  try {
    const extracted = await extract(markdown, "markdown");
    const storedBy = `connection:${connectionId}`;
    for (const fact of extracted.facts) {
      const id = `src_fact_${createHash("sha256").update(`${tenantId}:${sourceRef}:${fact.key}`).digest("hex").slice(0, 16)}`;
      await upsertFact({
        id,
        tenantId,
        key: fact.key,
        valueJson: { value: fact.value },
        confidence: Math.min(fact.confidence, CONNECTOR_FACT_CONFIDENCE_CAP),
        category: fact.category,
        sourceRef,
        storedBy,
        scope: CONNECTOR_SCOPE
      });
    }
    for (const dec of extracted.decisions) {
      const id = `src_dec_${createHash("sha256").update(`${tenantId}:${sourceRef}:${dec.title}`).digest("hex").slice(0, 16)}`;
      await upsertDecision({
        id,
        tenantId,
        title: dec.title,
        rationale: dec.rationale,
        status: "open",
        sourceRef,
        storedBy,
        scope: CONNECTOR_SCOPE
      });
    }
    for (const task of extracted.tasks) {
      const id = `src_task_${createHash("sha256").update(`${tenantId}:${sourceRef}:${task.title}`).digest("hex").slice(0, 16)}`;
      await upsertTask({
        id,
        tenantId,
        title: task.title,
        status: "open",
        sourceRef,
        storedBy,
        scope: CONNECTOR_SCOPE
      });
    }
  } catch (err) {
    console.error(`[connector-sync] extraction failed for ${sourceRef}:`, (err as Error).message);
  }
}
