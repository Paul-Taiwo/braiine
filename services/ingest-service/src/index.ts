export {
  prisma,
  toJson,
  ensureTenant,
  insertMemoryEvent,
  appendEventLog,
  appendEventLink,
  listConventions,
  queryMemoryEvents,
  recordFeedback,
  recordPolicyTrace,
  upsertDecision,
  upsertFact,
  upsertTask
} from "./db.js";

export { enqueueConsolidation, getProjectionFreshnessLagMs, getProjectionQueueStats, processConsolidationQueue } from "./consolidator.js";
export { extractFromText, type ExtractedItemSets } from "./ingest.js";
export {
  createArtifact,
  indexArtifactChunks,
  listArtifacts,
  loadSkill,
  parseSkillFrontmatter,
  parseSkillFrontmatterRaw,
  readArtifact,
  readSkillFile
} from "./artifact.js";
export type { LoadedSkill, ParsedSkillFrontmatter, ParsedSkillMeta, SkillManifestEntry } from "./artifact.js";
export { extractText, isSupportedMimeType, mimeTypeFromExtension, SUPPORTED_MIME_TYPES, type SupportedMimeType } from "./text-extractor.js";
export { createUploadQueue, startUploadWorker, UPLOAD_QUEUE_NAME, type UploadJobData } from "./upload-queue.js";
export { runSyncRoot, CONNECTOR_FACT_CONFIDENCE_CAP, type SyncResult } from "./connector-sync.js";
export {
  CONNECTOR_SYNC_QUEUE_NAME,
  RECONCILE_STALE_MS,
  createConnectorSyncQueue,
  enqueueSyncRoot,
  enqueueDueReconciles,
  startConnectorSyncWorker,
  registerBuiltinAdapters,
  type ConnectorSyncJobData
} from "./connector-queue.js";
export {
  ARTIFACT_INDEX_QUEUE_NAME,
  createArtifactIndexQueue,
  enqueueArtifactIndex,
  processArtifactIndexJob,
  startArtifactIndexWorker,
  type ArtifactIndexJobData
} from "./artifact-index-queue.js";
