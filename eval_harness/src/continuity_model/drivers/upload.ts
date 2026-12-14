import { createHash } from "node:crypto";
import { prisma, processUploadJob, type UploadJobData } from "@one-brain/ingest-service";
import { putObject } from "@one-brain/storage";
import { writeScope, type Op } from "../model.js";
import { attempt } from "./outcome.js";
import { extractedFrom, realScope, type DriverResult, type Fixture } from "./fixture.js";

export async function uploadExtract(fixture: Fixture, op: Extract<Op, { type: "extract" }>): Promise<DriverResult> {
  const tenantId = fixture.tenants.t1;
  const userId = fixture.users[op.principal];
  const scope = realScope(fixture, writeScope(op.principal, op.scope));
  const content = JSON.stringify(extractedFrom(op.claims));
  const uploadId = `up_${createHash("sha256").update(JSON.stringify([fixture.run, op.opKey, op.source, content]))
    .digest("hex").slice(0, 24)}`;
  const replaceArtifactId = fixture.uploads.get(op.source);
  const storageKey = `${tenantId}/uploads/${uploadId}`;
  await putObject(storageKey, content, "text/markdown");
  await prisma.documentUpload.upsert({ where: { id: uploadId }, update: {}, create: {
    id: uploadId, tenantId, userId, originalName: `${op.source}.md`, mimeType: "text/markdown",
    sizeBytes: BigInt(Buffer.byteLength(content)), storageKey, runLlmExtraction: true
  } });
  const data: UploadJobData = { uploadId, tenantId, userId, storageKey, mimeType: "text/markdown",
    originalName: `${op.source}.md`, extractText: true, runLlmExtraction: true,
    scopeType: scope.scopeType, scopeId: scope.scopeId,
    ...(replaceArtifactId ? { replaceArtifactId } : {}) };
  const result = await attempt(() => processUploadJob({ data } as Parameters<typeof processUploadJob>[0]));
  if (result.outcome === "ok" && !replaceArtifactId) fixture.uploads.set(op.source, `art_${uploadId}`);
  return result;
}
