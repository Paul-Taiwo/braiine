import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { commitConnectorArtifactDocument, commitConnectorDocumentRetirement,
  commitFolderCreate, continuityNow, formatContinuityError, prepareArtifactCreate,
  prepareArtifactDelete, prepareArtifactUpdate,
  prepareExtractedClaims, prepareFolderCreate, queueArtifactStorageCleanup,
  releaseArtifactStorageCleanup,
  resolveConnectionPrincipal,
  type ConnectorClaimManifest, type ExtractedClaimInput,
  type PreparedExtractedClaims } from "@one-brain/continuity-writes";
import { ConnectorAuthError, type ConnectorAdapter, type ConnectorCredentials } from "@one-brain/connectors";
import { putObject } from "@one-brain/storage";
import { queueLegacyArtifactStorageCleanup } from "./artifact.js";
import { extractFromText, type ExtractedItemSets, type IngestTextFormat } from "./ingest.js";
import { connectorClaimFingerprint } from "./connector-claims.js";

export const CONNECTOR_FACT_CONFIDENCE_CAP = 0.6;

function connectorScope(tenantId: string) {
  return { scopeType: "org" as const, scopeId: tenantId };
}

function sourceId(kind: "fact" | "dec" | "task", tenantId: string, connectionId: string,
  sourceRef: string, key: string, generation?: string): string {
  const hash = createHash("sha256").update(`${tenantId}:${connectionId}:${sourceRef}:${key}${generation ? `:${generation}` : ""}`)
    .digest("hex").slice(0, 16);
  return `src_${kind}_${hash}`;
}

function connectorArtifactId(rootId: string, externalId: string, generation?: string): string {
  const seed = generation ? `${rootId}:${externalId}:${generation}` : `${rootId}:${externalId}`;
  return `art_sync_${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

function connectorDocumentOperationKey(input: { tenantId: string; connectionId: string;
  rootId: string; externalId: string; revision: string; artifactId: string;
  priorVersion: string | null }): string {
  return `connector-document:${createHash("sha256").update(JSON.stringify([
    input.tenantId, input.connectionId, input.rootId, input.externalId,
    input.revision, input.artifactId, input.priorVersion
  ])).digest("hex")}`;
}

type ClaimManifest = { facts: string[]; decisions: string[]; tasks: string[]; conventions: string[] };

function claimManifest(extracted: ExtractedItemSets): ClaimManifest {
  return { facts: extracted.facts.map((item) => item.key),
    decisions: extracted.decisions.map((item) => item.title),
    tasks: extracted.tasks.map((item) => item.title),
    conventions: extracted.conventions.map((item) => item.key) };
}

function readClaimManifest(parsedMeta: Prisma.JsonValue | null): ClaimManifest | null {
  if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) return null;
  const claims = parsedMeta.claims;
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
  const keys = ["facts", "decisions", "tasks", "conventions"] as const;
  if (!keys.every((key) => Array.isArray(claims[key])
    && claims[key].every((value: unknown) => typeof value === "string"))) return null;
  return claims as ClaimManifest;
}

function mergeClaimManifests(a: ClaimManifest, b: ClaimManifest): ClaimManifest {
  return { facts: [...new Set([...a.facts, ...b.facts])],
    decisions: [...new Set([...a.decisions, ...b.decisions])],
    tasks: [...new Set([...a.tasks, ...b.tasks])],
    conventions: [...new Set([...a.conventions, ...b.conventions])] };
}

const emptyClaimManifest = (): ClaimManifest => ({ facts: [], decisions: [], tasks: [], conventions: [] });

async function replaceConnectorArtifact(input: {
  tenantId: string;
  connectionId: string;
  principal: Awaited<ReturnType<typeof resolveConnectionPrincipal>>;
  operationKey: string;
  artifactId: string;
  title: string;
  markdown: string;
  sourceRef: string;
  externalUrl: string | null;
  claims?: ClaimManifest;
  preparedClaims?: PreparedExtractedClaims;
  retirementKeep?: (tx: Prisma.TransactionClient) => Promise<ConnectorClaimManifest | null>;
  commitDocument: (tx: Prisma.TransactionClient) => Promise<void>;
}): Promise<void> {
  const artifact = await prisma.artifact.findUniqueOrThrow({
    where: { tenantId_id: { tenantId: input.tenantId, id: input.artifactId } }
  });
  const storedBy = `connection:${input.connectionId}`;
  if (artifact.storedBy !== storedBy || artifact.scopeType !== "org"
    || artifact.scopeId !== input.tenantId) {
    throw new Error("VERSION_CONFLICT: Connector cannot replace an artifact owned by another source");
  }
  const storageKey = `${input.tenantId}/artifacts/${input.artifactId}/revisions/${randomUUID()}`;
  const prepared = await prepareArtifactUpdate({ tenantId: input.tenantId,
    artifactId: input.artifactId, expectedUpdatedAt: artifact.updatedAt.toISOString(),
    expectedStorageKey: artifact.storageKey, name: input.title,
    description: input.markdown.slice(0, 200), storageKey,
    contentHash: createHash("sha256").update(input.markdown).digest("hex"),
    mimeType: "text/markdown", sizeBytes: Buffer.byteLength(input.markdown, "utf-8"),
    parsedMeta: { sourceRef: input.sourceRef, externalUrl: input.externalUrl,
      connectionId: input.connectionId, ...(input.claims ? { claims: input.claims } : {}) },
    inlineIndex: false, restoreConnectorVisibility: artifact.visibility === "archived",
    operationKey: input.operationKey, principal: input.principal });
  await queueArtifactStorageCleanup(input.tenantId, storageKey);
  try {
    await putObject(storageKey, input.markdown, "text/markdown");
    await commitConnectorArtifactDocument({ tenantId: input.tenantId,
      connectionId: input.connectionId, sourceRef: input.sourceRef,
      artifact: { kind: "update", prepared }, chunks: [], claims: input.preparedClaims,
      retirementKeep: input.retirementKeep, commitDocument: input.commitDocument });
  } catch (error) {
    await releaseArtifactStorageCleanup(input.tenantId, storageKey);
    throw error;
  }
  await queueLegacyArtifactStorageCleanup(input.tenantId, input.artifactId);
}

async function createOrRecoverConnectorArtifact(input: {
  tenantId: string;
  connectionId: string;
  principal: Awaited<ReturnType<typeof resolveConnectionPrincipal>>;
  operationKey: string;
  artifactId: string;
  title: string;
  markdown: string;
  sourceRef: string;
  externalUrl: string | null;
  claims?: ClaimManifest;
  preparedClaims?: PreparedExtractedClaims;
  retirementKeep?: (tx: Prisma.TransactionClient) => Promise<ConnectorClaimManifest | null>;
  folderId: string;
  commitDocument: (tx: Prisma.TransactionClient) => Promise<void>;
}): Promise<void> {
  const stranded = await prisma.artifact.findUnique({
    where: { tenantId_id: { tenantId: input.tenantId, id: input.artifactId } }
  });
  if (stranded) {
    await replaceConnectorArtifact(input);
    return;
  }
  const storageKey = `${input.tenantId}/artifacts/${input.artifactId}/revisions/${randomUUID()}`;
  const prepared = await prepareArtifactCreate({ tenantId: input.tenantId,
    artifactId: input.artifactId, name: input.title,
    description: input.markdown.slice(0, 200), artifactType: "doc",
    mimeType: "text/markdown", storageKey,
    contentHash: createHash("sha256").update(input.markdown).digest("hex"),
    sizeBytes: Buffer.byteLength(input.markdown, "utf-8"),
    visibility: "org", scope: connectorScope(input.tenantId),
    storedBy: `connection:${input.connectionId}`, folderId: input.folderId,
    parsedMeta: { sourceRef: input.sourceRef, externalUrl: input.externalUrl,
      connectionId: input.connectionId, ...(input.claims ? { claims: input.claims } : {}) },
    shouldIndex: true, operationKey: input.operationKey, principal: input.principal });
  await queueArtifactStorageCleanup(input.tenantId, storageKey);
  try {
    await putObject(storageKey, input.markdown, "text/markdown");
    await commitConnectorArtifactDocument({ tenantId: input.tenantId,
      connectionId: input.connectionId, sourceRef: input.sourceRef,
      artifact: { kind: "create", prepared }, chunks: [], claims: input.preparedClaims,
      retirementKeep: input.retirementKeep, commitDocument: input.commitDocument });
  } catch (error) {
    await releaseArtifactStorageCleanup(input.tenantId, storageKey);
    throw error;
  }
}

async function retireConnectorDocument(input: {
  tenantId: string;
  connectionId: string;
  kind: string;
  principal: Awaited<ReturnType<typeof resolveConnectionPrincipal>>;
  document: { id: string; externalId: string; externalRevision: string;
    artifactId: string; syncedAt: Date };
}): Promise<boolean> {
  const { tenantId, connectionId, kind, document } = input;
  const sourceRef = `source://${kind}/${document.externalId}`;
  const storedBy = `connection:${connectionId}`;
  const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: {
    tenantId, id: document.artifactId } } });
  const operationKey = `connector-retire:${createHash("sha256").update(JSON.stringify([
    tenantId, connectionId, document.id, document.externalRevision,
    document.syncedAt.toISOString(), artifact?.storageKey ?? null
  ])).digest("hex")}`;
  const preparedArtifact = artifact?.storedBy === storedBy
    ? await prepareArtifactDelete({ tenantId, artifactId: document.artifactId,
      operationKey, principal: input.principal }) : undefined;
  return commitConnectorDocumentRetirement({ tenantId, connectionId, sourceRef,
    documentId: document.id, artifactId: document.artifactId,
    expectedSyncedAt: document.syncedAt, operationKey, preparedArtifact,
    keep: (tx) => siblingClaimManifest(tx, tenantId, connectionId,
      document.externalId, document.id) });
}

export interface SyncResult {
  runId: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
}

type Extractor = (text: string, format: IngestTextFormat) => Promise<ExtractedItemSets>;

function conventionSource(sourceRef: string, connectionId: string): string {
  return `${sourceRef}#connection=${connectionId}`;
}

async function wasConnectorClaimDeleted(kind: "fact" | "decision" | "task", tenantId: string,
  sourceRef: string, storedBy: string, key: string, candidateId: string): Promise<boolean> {
  const fingerprint = connectorClaimFingerprint(kind, sourceRef, storedBy, key);
  const marked = await prisma.eventLog.findFirst({ where: { tenantId,
    eventType: `knowledge.${kind}_deleted`,
    OR: [{ payloadJson: { path: ["sourceClaimFingerprint"], equals: fingerprint } },
      { sourceRef: `${kind}://${candidateId}` }] }, select: { id: true } });
  if (marked) return true;
  const historicalIds = kind === "fact"
    ? (await prisma.factRevision.findMany({ where: { tenantId, sourceRef, key, storedBy },
      select: { factId: true }, distinct: ["factId"] })).map((row) => row.factId)
    : kind === "decision"
      ? (await prisma.decisionRevision.findMany({ where: { tenantId, sourceRef,
        title: key, storedBy }, select: { decisionId: true },
      distinct: ["decisionId"] })).map((row) => row.decisionId)
      : (await prisma.taskRevision.findMany({ where: { tenantId, sourceRef,
        title: key, storedBy }, select: { taskId: true },
      distinct: ["taskId"] })).map((row) => row.taskId);
  if (historicalIds.length === 0) return false;
  return !!(await prisma.eventLog.findFirst({ where: { tenantId,
    eventType: `knowledge.${kind}_deleted`,
    OR: [{ resourceId: { in: historicalIds } },
      { sourceRef: { in: historicalIds.map((id) => `${kind}://${id}`) } }] },
  select: { id: true } }));
}

async function wasConnectorClaimTransferred(kind: "fact" | "decision" | "task",
  tenantId: string, candidateId: string): Promise<boolean> {
  return !!(await prisma.eventLog.findFirst({ where: { tenantId,
    eventType: `knowledge.${kind}_transferred`, resourceType: kind, resourceId: candidateId,
    scopeType: "org", scopeId: tenantId }, select: { id: true } }));
}

async function siblingClaimManifest(tx: Prisma.TransactionClient, tenantId: string,
  connectionId: string, externalId: string, excludeDocumentId?: string): Promise<ClaimManifest | null> {
  const siblings = await tx.syncedDocument.findMany({ where: { tenantId, externalId,
    ...(excludeDocumentId ? { id: { not: excludeDocumentId } } : {}), deletedAt: null,
    syncRoot: { connectionId, extractFacts: true, deletedAt: null } } });
  let keep = emptyClaimManifest();
  for (const sibling of siblings) {
    const artifact = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: sibling.artifactId } },
      select: { parsedMeta: true } });
    const claims = readClaimManifest(artifact?.parsedMeta ?? null);
    if (!claims) return null;
    keep = mergeClaimManifests(keep, claims);
  }
  return keep;
}

async function retireRevisedConnectorClaims(tx: Prisma.TransactionClient, input: {
  tenantId: string; connectionId: string; externalId: string; sourceRef: string;
  documentId?: string; extracted: ExtractedItemSets;
}): Promise<ConnectorClaimManifest | null> {
  const siblings = await siblingClaimManifest(tx, input.tenantId, input.connectionId,
    input.externalId, input.documentId);
  return siblings ? mergeClaimManifests(claimManifest(input.extracted), siblings) : null;
}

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
  const principal = await resolveConnectionPrincipal(tenantId, connection.id);
  const runId = `run_${randomUUID()}`;

  await prisma.syncRun.create({
    data: { id: runId, tenantId, connectionId: connection.id, syncRootId: root.id, kind: runKind }
  });

  const counts = { created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0 };
  const unitErrors: string[] = [];

  try {
    const currentRoot = await prisma.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
    if (currentRoot.tenantId !== tenantId || currentRoot.connectionId !== connection.id) {
      throw new Error("INVALID_SCOPE: Connector root belongs to another connection");
    }
    let folderId = currentRoot.folderId;
    if (!folderId) {
      const candidateId = `fold_${createHash("sha256").update(`${tenantId}:${root.id}`)
        .digest("hex").slice(0, 16)}`;
      const preparedFolder = await prepareFolderCreate({ tenantId, folderId: candidateId,
        name: currentRoot.title, folderKind: "connector", scope: connectorScope(tenantId),
        operationKey: `connector-folder:${root.id}`, principal });
      folderId = await prisma.$transaction(async (tx) => {
        await commitFolderCreate(preparedFolder, tx);
        const changed = await tx.syncRoot.updateMany({ where: { id: root.id, tenantId,
          connectionId: connection.id, folderId: null }, data: { folderId: candidateId } });
        if (changed.count !== 1) {
          const linked = await tx.syncRoot.findUniqueOrThrow({ where: { id: root.id } });
          if (linked.folderId !== candidateId) {
            throw new Error("VERSION_CONFLICT: Connector root folder changed during sync");
          }
        }
        return candidateId;
      }, { timeout: 30_000 });
    }

    const units = await adapter.fetchTree(credentials, root.externalId);
    const seen = new Set(units.map((u) => u.externalId));

    const allDocuments = await prisma.syncedDocument.findMany({ where: { syncRootId: root.id } });
    const existing = allDocuments.filter((document) => document.deletedAt === null);
    const byExternalId = new Map(existing.map((d) => [d.externalId, d]));
    const tombstones = new Map(allDocuments.filter((document) => document.deletedAt !== null)
      .map((document) => [document.externalId, document]));
    for (const unit of units) {
      try {
      const known = byExternalId.get(unit.externalId);
      if (known && known.externalRevision === unit.revision) {
        await queueLegacyArtifactStorageCleanup(tenantId, known.artifactId);
        counts.skipped += 1;
        continue;
      }

      const doc = await adapter.fetchContent(credentials, unit);
      const sourceRef = `source://${connection.kind}/${unit.externalId}`;
      const tombstone = tombstones.get(unit.externalId);

      let extracted: ExtractedItemSets | undefined;
      let preparedClaims: PreparedExtractedClaims | undefined;
      if (currentRoot.extractFacts) {
        const prepared = await extractCapped(extract, doc.markdown, tenantId, connection.id, root.id,
          sourceRef, unit.revision, principal, tombstone?.deletedAt?.toISOString() ?? known?.generation ?? undefined);
        extracted = prepared.extracted;
        preparedClaims = prepared.prepared;
      }

      if (!known) {
        const priorArtifact = tombstone ? await prisma.artifact.findUnique({
          where: { tenantId_id: { tenantId, id: tombstone.artifactId } }
        }) : null;
        const generation = priorArtifact && priorArtifact.storedBy !== `connection:${connection.id}`
          ? `takeover:${tombstone!.id}:${tombstone!.artifactId}` : undefined;
        const artifactId = connectorArtifactId(root.id, unit.externalId, generation);
        const operationKey = connectorDocumentOperationKey({ tenantId, connectionId: connection.id,
          rootId: root.id, externalId: unit.externalId, revision: unit.revision,
          artifactId, priorVersion: tombstone?.deletedAt?.toISOString() ?? null });
        const retirementKeep = extracted && preparedClaims
          ? (tx: Prisma.TransactionClient) => retireRevisedConnectorClaims(tx, {
            tenantId, connectionId: connection.id, externalId: unit.externalId,
            sourceRef, documentId: tombstone?.id, extracted }) : undefined;
        const commitDocument = async (tx: Prisma.TransactionClient) => {
          if (tombstone) {
            const changed = await tx.syncedDocument.updateMany({ where: {
              id: tombstone.id, tenantId, deletedAt: tombstone.deletedAt
            }, data: { deletedAt: null, externalRevision: unit.revision,
              externalUrl: doc.url ?? null, artifactId, syncedAt: new Date(),
              generation: tombstone.deletedAt?.toISOString() ?? null } });
            if (changed.count !== 1) throw new Error("VERSION_CONFLICT: Synced document changed during restore");
          } else {
            await tx.syncedDocument.create({ data: {
              id: `sdoc_${randomUUID().slice(0, 12)}`, tenantId, syncRootId: root.id,
              externalId: unit.externalId, externalRevision: unit.revision,
              externalUrl: doc.url ?? null, artifactId
            } });
          }
        };
        await createOrRecoverConnectorArtifact({ tenantId, connectionId: connection.id,
          principal, operationKey, artifactId, preparedClaims, retirementKeep,
          title: doc.title, markdown: doc.markdown, sourceRef, externalUrl: doc.url ?? null,
          claims: extracted ? claimManifest(extracted) : undefined, folderId, commitDocument });
        counts.created += 1;
      } else {
        const priorArtifact = await prisma.artifact.findUnique({
          where: { tenantId_id: { tenantId, id: known.artifactId } }
        });
        const detached = priorArtifact && priorArtifact.storedBy !== `connection:${connection.id}`;
        if (detached) await queueLegacyArtifactStorageCleanup(tenantId, known.artifactId);
        const artifactId = detached
          ? connectorArtifactId(root.id, unit.externalId, `takeover:${known.id}:${known.artifactId}`)
          : known.artifactId;
        const operationKey = connectorDocumentOperationKey({ tenantId, connectionId: connection.id,
          rootId: root.id, externalId: unit.externalId, revision: unit.revision,
          artifactId, priorVersion: known.syncedAt.toISOString() });
        const retirementKeep = extracted && preparedClaims
          ? (tx: Prisma.TransactionClient) => retireRevisedConnectorClaims(tx, {
            tenantId, connectionId: connection.id, externalId: unit.externalId,
            sourceRef, documentId: known.id, extracted }) : undefined;
        const commitDocument = async (tx: Prisma.TransactionClient) => {
            const changed = await tx.syncedDocument.updateMany({ where: {
              id: known.id, tenantId, externalRevision: known.externalRevision, deletedAt: null
            }, data: { externalRevision: unit.revision,
              externalUrl: doc.url ?? null, artifactId, syncedAt: new Date() } });
            if (changed.count !== 1) throw new Error("VERSION_CONFLICT: Synced document changed during update");
        };
        const artifactInput = { tenantId, connectionId: connection.id, principal,
          operationKey, preparedClaims, retirementKeep, artifactId,
          title: doc.title, markdown: doc.markdown, sourceRef, externalUrl: doc.url ?? null,
          claims: extracted ? claimManifest(extracted) : undefined, commitDocument };
        if (detached || !priorArtifact) {
          await createOrRecoverConnectorArtifact({ ...artifactInput, folderId });
        } else {
          await replaceConnectorArtifact(artifactInput);
        }
        counts.updated += 1;
      }
      } catch (error) {
        if (error instanceof ConnectorAuthError) throw error;
        unitErrors.push(`${unit.externalId}: ${formatContinuityError(error)}`);
        counts.skipped += 1;
        counts.failed += 1;
      }
    }

    for (const stale of existing) {
      if (seen.has(stale.externalId)) continue;
      try {
        if (await retireConnectorDocument({ tenantId, connectionId: connection.id,
          principal, kind: connection.kind, document: stale })) counts.deleted += 1;
      } catch (error) {
        unitErrors.push(`${stale.externalId}: ${formatContinuityError(error)}`);
        counts.skipped += 1;
        counts.failed += 1;
      }
    }

    await prisma.syncRoot.update({ where: { id: root.id }, data: { lastSyncedAt: new Date() } });
    await prisma.syncRun.update({
      where: { id: runId },
      data: {
        status: counts.failed ? "partial" : "done",
        finishedAt: new Date(),
        errorMessage: unitErrors.length ? unitErrors.join("; ").slice(0, 500) : null,
        createdCount: counts.created,
        updatedCount: counts.updated,
        deletedCount: counts.deleted,
        skippedCount: counts.skipped
      }
    });
  } catch (err) {
    await prisma.syncRun.update({
      where: { id: runId },
      data: { status: "failed", finishedAt: new Date(), errorMessage: formatContinuityError(err).slice(0, 500) }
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
  rootId: string,
  sourceRef: string,
  documentRevision: string,
  principal: Awaited<ReturnType<typeof resolveConnectionPrincipal>>,
  generation?: string
): Promise<{ extracted: ExtractedItemSets; prepared: PreparedExtractedClaims }> {
  const extracted = await extract(markdown, "markdown");
  const storedBy = `connection:${connectionId}`;
  const scope = connectorScope(tenantId);
  const inputs: ExtractedClaimInput[] = [];
  for (const fact of extracted.facts) {
    const human = await prisma.fact.findFirst({ where: { tenantId, key: fact.key,
      scopeType: "org", scopeId: tenantId,
      OR: [{ storedBy: null }, { storedBy: { not: { startsWith: "connection:" } } }],
      AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
        { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] }]
    }, select: { id: true } });
    const claims = await prisma.fact.findMany({ where: { tenantId, sourceRef,
      key: fact.key, scopeType: "org", scopeId: tenantId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const active = claims.find((claim) => claim.storedBy === storedBy
      && (claim.validUntil === null || claim.validUntil > continuityNow()));
    if (!active && (human || claims.some((claim) => claim.storedBy
      && !claim.storedBy.startsWith("connection:")))) continue;
    const candidateId = sourceId("fact", tenantId, connectionId, sourceRef, fact.key, generation);
    const byId = await prisma.fact.findUnique({ where: { tenantId_id: { tenantId, id: candidateId } },
      select: { scopeType: true, scopeId: true, sourceRef: true, storedBy: true } });
    if (!active && byId?.sourceRef === sourceRef && (byId.scopeType !== "org"
      || byId.scopeId !== tenantId || byId.storedBy !== storedBy)) continue;
    if (!byId && await wasConnectorClaimTransferred("fact", tenantId, candidateId)) continue;
    if (await wasConnectorClaimDeleted("fact", tenantId, sourceRef, storedBy, fact.key, candidateId)) continue;
    const id = active?.id ?? sourceId("fact", tenantId, connectionId, sourceRef, fact.key,
      claims.some((claim) => claim.id === candidateId) ? randomUUID() : generation);
    inputs.push({ kind: "fact", value: {
      id,
      tenantId,
      key: fact.key,
      valueJson: { value: fact.value },
      confidence: Math.min(fact.confidence, CONNECTOR_FACT_CONFIDENCE_CAP),
      category: fact.category,
      sourceRef,
      storedBy,
      scope
    } });
  }
  for (const dec of extracted.decisions) {
    const claims = await prisma.decision.findMany({ where: { tenantId, sourceRef,
      title: dec.title, scopeType: "org", scopeId: tenantId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const active = claims.find((claim) => claim.storedBy === storedBy && claim.status !== "archived");
    if (!active && claims.some((claim) => claim.storedBy
      && !claim.storedBy.startsWith("connection:"))) continue;
    const candidateId = sourceId("dec", tenantId, connectionId, sourceRef, dec.title, generation);
    const byId = await prisma.decision.findUnique({ where: { tenantId_id: { tenantId, id: candidateId } },
      select: { scopeType: true, scopeId: true, sourceRef: true, storedBy: true } });
    if (!active && byId?.sourceRef === sourceRef && (byId.scopeType !== "org"
      || byId.scopeId !== tenantId || byId.storedBy !== storedBy)) continue;
    if (!byId && await wasConnectorClaimTransferred("decision", tenantId, candidateId)) continue;
    if (await wasConnectorClaimDeleted("decision", tenantId, sourceRef, storedBy, dec.title, candidateId)) continue;
    const id = active?.id ?? sourceId("dec", tenantId, connectionId, sourceRef, dec.title,
      claims.some((claim) => claim.id === candidateId) ? randomUUID() : generation);
    inputs.push({ kind: "decision", value: {
      id,
      tenantId,
      title: dec.title,
      rationale: dec.rationale,
      status: "open",
      sourceRef,
      storedBy,
      scope
    } });
  }
  for (const task of extracted.tasks) {
    const claims = await prisma.task.findMany({ where: { tenantId, sourceRef,
      title: task.title, scopeType: "org", scopeId: tenantId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const active = claims.find((claim) => claim.storedBy === storedBy && claim.status !== "archived");
    if (!active && claims.some((claim) => claim.storedBy
      && !claim.storedBy.startsWith("connection:"))) continue;
    const candidateId = sourceId("task", tenantId, connectionId, sourceRef, task.title, generation);
    const byId = await prisma.task.findUnique({ where: { tenantId_id: { tenantId, id: candidateId } },
      select: { scopeType: true, scopeId: true, sourceRef: true, storedBy: true } });
    if (!active && byId?.sourceRef === sourceRef && (byId.scopeType !== "org"
      || byId.scopeId !== tenantId || byId.storedBy !== storedBy)) continue;
    if (!byId && await wasConnectorClaimTransferred("task", tenantId, candidateId)) continue;
    if (await wasConnectorClaimDeleted("task", tenantId, sourceRef, storedBy, task.title, candidateId)) continue;
    const id = active?.id ?? sourceId("task", tenantId, connectionId, sourceRef, task.title,
      claims.some((claim) => claim.id === candidateId) ? randomUUID() : generation);
    inputs.push({ kind: "task", value: {
      id,
      tenantId,
      title: task.title,
      status: "open",
      sourceRef,
      storedBy,
      scope
    } });
  }
  for (const convention of extracted.conventions) {
    const id = `src_conv_${createHash("sha256").update(`${tenantId}:${connectionId}:${sourceRef}:${convention.key}`).digest("hex").slice(0, 16)}`;
    const source = conventionSource(sourceRef, connectionId);
    const byId = await prisma.convention.findUnique({ where: { id },
      select: { tenantId: true, scopeType: true, scopeId: true,
        key: true, source: true } });
    if (!byId || byId.tenantId !== tenantId || byId.scopeType !== "org"
      || byId.scopeId !== tenantId || byId.key !== convention.key
      || byId.source !== source) {
      const ownedBefore = await prisma.conventionRevision.findFirst({ where: {
        tenantId, conventionId: id, key: convention.key, source }, select: { captureSeq: true } });
      if (ownedBefore) continue;
    }
    inputs.push({ kind: "convention", value: {
      id, tenantId, scope, key: convention.key, value: convention.value,
      source, category: "ingested"
    } });
  }
  return { extracted, prepared: await prepareExtractedClaims(inputs, principal,
    { tenantId, scope }, `${rootId}:${sourceRef}:${documentRevision}:${generation ?? "initial"}`) };
}
