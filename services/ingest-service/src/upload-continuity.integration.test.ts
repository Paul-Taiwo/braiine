import { execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import { prisma } from "@one-brain/db";
import { deleteObject, getObjectBuffer, putObject } from "@one-brain/storage";
import { commit, commitRecordDelete, commitTransfer, dispatchArtifactOutbox,
  prepare, prepareRecordDelete, prepareTransfer, writeDecisionForPrincipal } from "@one-brain/continuity-writes";
import { extractFromText } from "./ingest.js";
import { processUploadJob, recordUploadFailure, writeUploadExtractedClaims, type UploadJobData } from "./upload-queue.js";

vi.mock("@one-brain/storage", () => {
  const objects = new Map<string, Buffer>();
  return {
    putObject: vi.fn(async (key: string, body: Buffer | string) => { objects.set(key, Buffer.from(body)); }),
    getObjectBuffer: vi.fn(async (key: string) => ({ body: objects.get(key) ?? Buffer.alloc(0),
      contentType: "text/markdown" })),
    getObject: vi.fn(async (key: string) => ({ body: objects.get(key)?.toString() ?? "",
      contentType: "text/markdown" })),
    deleteObject: vi.fn(async (key: string) => { objects.delete(key); })
  };
});

vi.mock("./ingest.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ingest.js")>(), extractFromText: vi.fn()
}));

beforeAll(() => {
  execSync("bash scripts/migrate_up.sh", { cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("upload extraction continuity", () => {
  it("attaches an uploaded restatement to an accepted decision without creating an open copy", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-similar-decision-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    const artifactId = `art_${uploadId}`;
    const storageKey = `${tenantId}/uploads/${uploadId}/source.md`;
    const scope = { scopeType: "individual" as const, scopeId: userId };
    const decisionId = `accepted-${suffix}`;
    const title = "Single Write Path Decision";
    const rationale = "All continuity writes go through packages/continuity-writes";
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await writeDecisionForPrincipal({ id: decisionId, tenantId, title, rationale,
      status: "accepted", scope }, { kind: "user", userId });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 64n,
      storageKey, runLlmExtraction: true } });
    await putObject(storageKey, `${title}: ${rationale}`, "text/markdown");
    vi.mocked(extractFromText).mockResolvedValueOnce({ facts: [],
      decisions: [{ title, rationale }], tasks: [], conventions: [], entities: [], edges: [] });
    await processUploadJob({ data: { uploadId, tenantId, userId, storageKey,
      mimeType: "text/markdown", originalName: "source.md", extractText: true,
      runLlmExtraction: true, scopeType: "individual", scopeId: userId } } as Job<UploadJobData>);
    expect(await prisma.decision.findMany({ where: { tenantId },
      select: { id: true, status: true, revision: true } }))
      .toEqual([{ id: decisionId, status: "accepted", revision: 1 }]);
    const evidence = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
      resourceType: "decision", resourceId: decisionId,
      eventType: "knowledge.decision_evidence_attached" } });
    expect(await prisma.eventLink.findFirstOrThrow({ where: { tenantId,
      eventId: evidence.id, targetRef: `artifact://${artifactId}` } }))
      .toMatchObject({ linkType: "evidence" });
  }, 30_000);
  it("recreates a person's deleted claims when the same document is replaced", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-deleted-convention-${suffix}`;
    const userId = `owner-${suffix}`;
    const firstId = `first-${suffix}`;
    const artifactId = `art_${firstId}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const upload = async (uploadId: string, replaceArtifactId?: string) => {
      const storageKey = `${tenantId}/uploads/${uploadId}/source.md`;
      await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
        originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
        storageKey, runLlmExtraction: true } });
      await putObject(storageKey, "# Review handbook", "text/markdown");
      vi.mocked(extractFromText).mockResolvedValueOnce({
        facts: [{ key: "deploy.region", value: "glacier-37", confidence: 0.9 }],
        decisions: [{ title: "Deploy on Tuesday", rationale: "Review first" }],
        tasks: [{ title: "Review deployment", status: "open" }],
        conventions: [{ key: "deploy.window", value: "glacier-37" }],
        entities: [], edges: []
      });
      await processUploadJob({ data: { uploadId, tenantId, userId, storageKey,
        mimeType: "text/markdown", originalName: "source.md", extractText: true,
        runLlmExtraction: true, scopeType: "individual", scopeId: userId,
        replaceArtifactId } } as Job<UploadJobData>);
    };
    await upload(firstId);
    const original = await prisma.convention.findFirstOrThrow({ where: {
      tenantId, key: "deploy.window", source: `artifact://${artifactId}`,
    } });
    const fact = await prisma.fact.findFirstOrThrow({ where: { tenantId,
      key: "deploy.region", sourceRef: `artifact://${artifactId}` } });
    const decision = await prisma.decision.findFirstOrThrow({ where: { tenantId,
      title: "Deploy on Tuesday", sourceRef: `artifact://${artifactId}` } });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId,
      title: "Review deployment", sourceRef: `artifact://${artifactId}` } });
    await commit(await prepare({ kind: "fact.delete", tenantId, factId: fact.id,
      expectedRevision: fact.revision, operationKey: `web:fact:delete:${suffix}`,
      principal: { kind: "user", userId } }));
    for (const record of [{ kind: "decision" as const, id: decision.id,
      revision: decision.revision }, { kind: "task" as const, id: task.id,
      revision: task.revision }]) {
      await commitRecordDelete(await prepareRecordDelete({ kind: record.kind, tenantId,
        recordId: record.id, expectedRevision: record.revision,
        operationKey: `web:${record.kind}:delete:${suffix}`,
        principal: { kind: "user", userId } }));
    }
    await commitRecordDelete(await prepareRecordDelete({ kind: "convention", tenantId,
      recordId: original.id, operationKey: `web:convention:delete:${suffix}`,
      principal: { kind: "user", userId } }));
    expect(await prisma.convention.findUnique({ where: { id: original.id } })).toBeNull();
    const tombstone = await prisma.conventionRevision.findFirstOrThrow({ where: {
      tenantId, conventionId: original.id,
    }, orderBy: { captureSeq: "desc" } });
    expect(tombstone.captureKind).toBe("delete");
    await upload(`replacement-${suffix}`, artifactId);
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: original.id } }))
      .toMatchObject({ scopeType: "individual", scopeId: userId,
        value: "glacier-37", archivedAt: null });
    const latest = await prisma.conventionRevision.findFirstOrThrow({ where: {
      tenantId, conventionId: original.id,
    }, orderBy: { captureSeq: "desc" } });
    expect(latest.captureKind).toBe("write");
    expect(latest.captureSeq).toBeGreaterThan(tombstone.captureSeq);
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: fact.id } } })).toMatchObject({ valueJson: { value: "glacier-37" } });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } })).toMatchObject({ rationale: "Review first" });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } })).toMatchObject({ status: "open" });
    for (const [kind, id] of [["fact", fact.id], ["decision", decision.id],
      ["task", task.id]] as const) {
      const revisions = kind === "fact"
        ? await prisma.factRevision.findMany({ where: { tenantId, factId: id },
          orderBy: { captureSeq: "asc" }, select: { captureKind: true } })
        : kind === "decision"
          ? await prisma.decisionRevision.findMany({ where: { tenantId, decisionId: id },
            orderBy: { revision: "asc" }, select: { captureKind: true } })
          : await prisma.taskRevision.findMany({ where: { tenantId, taskId: id },
            orderBy: { captureSeq: "asc" }, select: { captureKind: true } });
      expect(revisions.map((row) => row.captureKind)).toEqual(["write", "delete", "write"]);
    }
  }, 30_000);

  it("replaces an upload after a person moves one extracted convention", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-moved-convention-${suffix}`;
    const userId = `owner-${suffix}`;
    const firstId = `first-${suffix}`;
    const artifactId = `art_${firstId}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const upload = async (uploadId: string, value: string, replaceArtifactId?: string) => {
      const storageKey = `${tenantId}/uploads/${uploadId}/source.md`;
      await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
        originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
        storageKey, runLlmExtraction: true } });
      await putObject(storageKey, `# Handbook ${value}`, "text/markdown");
      vi.mocked(extractFromText).mockResolvedValueOnce({
        facts: [{ key: "release.owner", value, confidence: 0.9 }],
        decisions: [], tasks: [], conventions: [{ key: "review.required", value }],
        entities: [], edges: []
      });
      await processUploadJob({ data: { uploadId, tenantId, userId, storageKey,
        mimeType: "text/markdown", originalName: "source.md", extractText: true,
        runLlmExtraction: true, scopeType: "org", scopeId: tenantId,
        replaceArtifactId } } as Job<UploadJobData>);
    };
    await upload(firstId, "First");
    const moved = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "review.required", source: `artifact://${artifactId}` } });
    await commitTransfer(await prepareTransfer({ kind: "convention", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: moved.id,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:convention:transfer:${suffix}`,
      principal: { kind: "user", userId } }));
    const detached = await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } });
    const replacementId = `replacement-${suffix}`;
    await upload(replacementId, "Second", artifactId);
    expect(await prisma.documentUpload.findUniqueOrThrow({ where: { id: replacementId } }))
      .toMatchObject({ status: "done", artifactId });
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: moved.id } }))
      .toMatchObject({ scopeType: "individual", scopeId: userId,
        value: detached.value, updatedAt: detached.updatedAt });
    expect(await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner",
      scopeType: "org", validUntil: null } })).toMatchObject({ valueJson: { value: "Second" } });
  }, 30_000);

  it("skips moved extracted records while replacing the remaining upload claim", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-moved-records-${suffix}`;
    const userId = `owner-${suffix}`;
    const firstId = `first-${suffix}`;
    const artifactId = `art_${firstId}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const upload = async (uploadId: string, value: string, replaceArtifactId?: string) => {
      const storageKey = `${tenantId}/uploads/${uploadId}/source.md`;
      await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
        originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
        storageKey, runLlmExtraction: true } });
      await putObject(storageKey, `# Handbook ${value}`, "text/markdown");
      vi.mocked(extractFromText).mockResolvedValueOnce({
        facts: [{ key: "release.owner", value, confidence: 0.9 }],
        decisions: [{ title: "Use database", rationale: value }],
        tasks: [{ title: "Migrate database", status: "open" }],
        conventions: [{ key: "deploy.window", value }], entities: [], edges: []
      });
      await processUploadJob({ data: { uploadId, tenantId, userId, storageKey,
        mimeType: "text/markdown", originalName: "source.md", extractText: true,
        runLlmExtraction: true, scopeType: "org", scopeId: tenantId,
        replaceArtifactId } } as Job<UploadJobData>);
    };
    await upload(firstId, "First");
    const fact = await prisma.fact.findFirstOrThrow({ where: { tenantId, key: "release.owner" } });
    const decision = await prisma.decision.findFirstOrThrow({ where: { tenantId, title: "Use database" } });
    const task = await prisma.task.findFirstOrThrow({ where: { tenantId, title: "Migrate database" } });
    await commitTransfer(await prepareTransfer({ kind: "fact", fromTenantId: tenantId,
      toTenantId: tenantId, recordId: fact.id, expectedRevision: fact.revision,
      toScope: { scopeType: "individual", scopeId: userId },
      operationKey: `web:fact:transfer:${suffix}`,
      principal: { kind: "user", userId } }));
    await prisma.decision.update({ where: { tenantId_id: { tenantId, id: decision.id } },
      data: { scopeType: "individual", scopeId: userId, storedBy: userId } });
    await prisma.task.update({ where: { tenantId_id: { tenantId, id: task.id } },
      data: { scopeType: "individual", scopeId: userId, storedBy: userId } });
    const movedFact = await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: fact.id } } });
    const movedDecision = await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } });
    const movedTask = await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } });
    const replacementId = `replacement-${suffix}`;
    await upload(replacementId, "Second", artifactId);
    expect(await prisma.documentUpload.findUniqueOrThrow({ where: { id: replacementId } }))
      .toMatchObject({ status: "done", artifactId });
    expect(await prisma.fact.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: fact.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        valueJson: movedFact.valueJson, revision: movedFact.revision });
    expect(await prisma.decision.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: decision.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        rationale: movedDecision.rationale, revision: movedDecision.revision });
    expect(await prisma.task.findUniqueOrThrow({ where: { tenantId_id: {
      tenantId, id: task.id } } })).toMatchObject({ scopeType: "individual", scopeId: userId,
        status: movedTask.status, revision: movedTask.revision });
    expect(await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "deploy.window", scopeType: "org" } })).toMatchObject({ value: "Second" });
  }, 30_000);

  it("does not turn a completed upload into failed when a stalled job reports failure", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-failure-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: `${tenantId}/uploads/source.md`, status: "done" } });
    await recordUploadFailure(uploadId, new Error("Stalled worker"));
    expect(await prisma.documentUpload.findUniqueOrThrow({ where: { id: uploadId } }))
      .toMatchObject({ status: "done", errorMessage: null });
  });
  it("records an uploaded artifact and its extracted fact in one audited scope version", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-audit-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    const artifactId = `art_${uploadId}`;
    const sourceKey = `${tenantId}/uploads/${uploadId}/source.md`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: sourceKey, runLlmExtraction: true } });
    await putObject(sourceKey, "# Source text", "text/markdown");
    vi.mocked(extractFromText).mockResolvedValueOnce({
      facts: [{ key: "billing.provider", value: "Acme", confidence: 0.9 }],
      decisions: [], tasks: [], conventions: [], entities: [], edges: []
    });
    await processUploadJob({ data: { uploadId, tenantId, userId, storageKey: sourceKey,
      mimeType: "text/markdown", originalName: "source.md", extractText: true,
      runLlmExtraction: true, scopeType: "individual", scopeId: userId } } as Job<UploadJobData>);
    const events = await prisma.eventLog.findMany({ where: { tenantId,
      eventType: { in: ["knowledge.artifact_created", "fact.created"] } } });
    expect(events.some((event) => event.eventType === "knowledge.artifact_created"
      && event.resourceId === artifactId)).toBe(true);
    const state = await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "individual",
        scopeId: userId, stateKey: "last_event" }
    } });
    expect(state.version).toBe(1n);
    expect(events.some((event) => event.id === state.sourceEventId
      && event.resourceId === artifactId)).toBe(true);
  });

  it("commits uploaded conventions and updates them when the document is replaced", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-convention-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    const sourceKey = `${tenantId}/uploads/${uploadId}/source.md`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: sourceKey, runLlmExtraction: true } });
    await putObject(sourceKey, "# Source text", "text/markdown");
    vi.mocked(extractFromText).mockResolvedValueOnce({ facts: [], decisions: [], tasks: [],
      conventions: [{ key: "deploy.window", value: "Friday" }], entities: [], edges: [] });
    await processUploadJob({ data: { uploadId, tenantId, userId, storageKey: sourceKey,
      mimeType: "text/markdown", originalName: "source.md", extractText: true,
      runLlmExtraction: true, scopeType: "org", scopeId: tenantId } } as Job<UploadJobData>);
    const first = await prisma.convention.findFirstOrThrow({ where: { tenantId,
      key: "deploy.window", source: `artifact://art_${uploadId}` } });
    expect(first).toMatchObject({ value: "Friday", scopeType: "org", scopeId: tenantId });
    expect(await prisma.eventLog.count({ where: { tenantId,
      resourceType: "convention" } })).toBe(1);
    const replacementId = `replacement-${suffix}`;
    const replacementKey = `${tenantId}/uploads/${replacementId}/source.md`;
    await prisma.documentUpload.create({ data: { id: replacementId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: replacementKey, runLlmExtraction: true } });
    await putObject(replacementKey, "# Revised source text", "text/markdown");
    vi.mocked(extractFromText).mockResolvedValueOnce({ facts: [], decisions: [], tasks: [],
      conventions: [{ key: "deploy.window", value: "Monday" }], entities: [], edges: [] });
    await processUploadJob({ data: { uploadId: replacementId, tenantId, userId,
      storageKey: replacementKey, mimeType: "text/markdown", originalName: "source.md",
      extractText: true, runLlmExtraction: true, scopeType: "org", scopeId: tenantId,
      replaceArtifactId: `art_${uploadId}` } } as Job<UploadJobData>);
    expect(await prisma.convention.findUniqueOrThrow({ where: { id: first.id } }))
      .toMatchObject({ value: "Monday", archivedAt: null });
    expect(await prisma.conventionRevision.count({ where: { tenantId,
      conventionId: first.id } })).toBe(2);
    const state = await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org",
        scopeId: tenantId, stateKey: "last_event" }
    } });
    expect(state.version).toBe(2n);
  });

  it("finishes a re-upload after another document supersedes one of its facts", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-superseded-${suffix}`;
    const userId = `owner-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    const upload = async (uploadId: string, value: string, replaceArtifactId?: string) => {
      const storageKey = `${tenantId}/uploads/${uploadId}/source.md`;
      await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
        originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
        storageKey, runLlmExtraction: true } });
      await putObject(storageKey, "# Source text", "text/markdown");
      vi.mocked(extractFromText).mockResolvedValueOnce({
        facts: [{ key: "billing.provider", value, confidence: 0.9 }],
        decisions: replaceArtifactId ? [{ title: "Review billing", rationale: "Checked" }] : [],
        tasks: [], conventions: [], entities: [], edges: []
      });
      await processUploadJob({ data: { uploadId, tenantId, userId, storageKey,
        mimeType: "text/markdown", originalName: "source.md", extractText: true,
        runLlmExtraction: true, scopeType: "individual", scopeId: userId,
        replaceArtifactId } } as Job<UploadJobData>);
    };
    const firstId = `first-${suffix}`;
    await upload(firstId, "First");
    const firstArtifact = await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: `art_${firstId}` }
    } });
    await upload(`second-${suffix}`, "Second");
    const firstFactId = `doc_fact_${createHash("sha256")
      .update(`${tenantId}:art_${firstId}:billing.provider`).digest("hex").slice(0, 16)}`;
    const expired = await prisma.fact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: firstFactId }
    } });
    expect(expired.validUntil).not.toBeNull();
    const revision = expired.revision;
    const replacementId = `replacement-${suffix}`;
    await upload(replacementId, "Third", `art_${firstId}`);
    expect((await prisma.documentUpload.findUniqueOrThrow({ where: { id: replacementId } })).status).toBe("done");
    expect((await prisma.fact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: firstFactId }
    } })).revision).toBe(revision);
    expect(await prisma.decision.count({ where: { tenantId, title: "Review billing" } })).toBe(1);
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: `art_${firstId}` }
    } });
    expect(artifact.storageKey).not.toBe(firstArtifact.storageKey);
    expect(artifact.vectorized).toBe(false);
    expect(await prisma.continuityOutbox.count({ where: { tenantId,
      queueName: "artifact-index", status: "pending" } })).toBeGreaterThan(0);
    const state = await prisma.workingState.findUniqueOrThrow({ where: {
      tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "individual",
        scopeId: userId, stateKey: "last_event" }
    } });
    expect(state.version).toBe(3n);
    if (!state.sourceEventId) throw new Error("replacement state has no source event");
    const anchor = await prisma.eventLog.findUniqueOrThrow({ where: { id: state.sourceEventId } });
    expect(anchor.eventType).toBe("knowledge.artifact_updated");
    expect(anchor.resourceId).toBe(artifact.id);
    expect(await prisma.continuityOutbox.count({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: firstArtifact.storageKey, status: "pending" } })).toBe(1);
  });

  it("leaves a completed artifact and object intact on worker retry", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-retry-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    const sourceKey = `${tenantId}/uploads/${uploadId}/source.md`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: sourceKey } });
    await putObject(sourceKey, "# Source text", "text/markdown");
    const data: UploadJobData = { uploadId, tenantId, userId, storageKey: sourceKey,
      mimeType: "text/markdown", originalName: "source.md", extractText: true,
      runLlmExtraction: false, scopeType: "individual", scopeId: userId };
    await processUploadJob({ data } as Job<UploadJobData>);
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: {
      tenantId_id: { tenantId, id: `art_${uploadId}` }
    } });
    await processUploadJob({ data } as Job<UploadJobData>);
    expect((await prisma.documentUpload.findUniqueOrThrow({ where: { id: uploadId } })).status).toBe("done");
    expect((await getObjectBuffer(artifact.storageKey)).body.toString()).toBe("# Source text");
  });

  it("rolls back the artifact when a later extracted claim conflicts", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-atomic-${suffix}`;
    const userId = `owner-${suffix}`;
    const uploadId = `upload-${suffix}`;
    const artifactId = `art_${uploadId}`;
    const sourceKey = `${tenantId}/uploads/${uploadId}/source.md`;
    const title = "Conflicting decision";
    const decisionId = `doc_dec_${createHash("sha256")
      .update(`${tenantId}:${artifactId}:${title}`).digest("hex").slice(0, 16)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    await prisma.documentUpload.create({ data: { id: uploadId, tenantId, userId,
      originalName: "source.md", mimeType: "text/markdown", sizeBytes: 14n,
      storageKey: sourceKey, runLlmExtraction: true } });
    await prisma.decision.create({ data: { id: decisionId, tenantId,
      scopeType: "org", scopeId: tenantId, title, status: "accepted" } });
    await putObject(sourceKey, "# Source text", "text/markdown");
    vi.mocked(extractFromText).mockResolvedValueOnce({
      facts: [{ key: "should.not.persist", value: "yes", confidence: 0.9 }],
      decisions: [{ title, rationale: "source" }], tasks: [], conventions: [], entities: [], edges: []
    });
    const data: UploadJobData = { uploadId, tenantId, userId, storageKey: sourceKey,
      mimeType: "text/markdown", originalName: "source.md", extractText: true,
      runLlmExtraction: true, scopeType: "individual", scopeId: userId };
    await expect(processUploadJob({ data } as Job<UploadJobData>)).rejects.toBeDefined();
    expect(await prisma.fact.count({ where: { tenantId, key: "should.not.persist" } })).toBe(0);
    expect(await prisma.artifact.count({ where: { tenantId, id: artifactId } })).toBe(0);
    const objectKey = vi.mocked(putObject).mock.calls.map(([key]) => key)
      .find((key) => key.startsWith(`${tenantId}/artifacts/${artifactId}/revisions/`));
    if (!objectKey) throw new Error("uncommitted object was not uploaded");
    expect(await prisma.continuityOutbox.count({ where: { tenantId,
      queueName: "storage-cleanup", jobKey: objectKey, status: "pending" } })).toBe(1);
    await dispatchArtifactOutbox({ tenantId, enqueueIndex: async () => {}, deleteObject });
    expect((await getObjectBuffer(objectKey)).body).toHaveLength(0);
  });

  it("commits one document as one version and rejects a member's org write", async () => {
    const suffix = randomUUID();
    const tenantId = `upload-boundary-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const memberId = `member-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const extracted = { facts: [{ key: "billing.provider", value: "Acme", confidence: 0.9 }],
      decisions: [{ title: "Use Acme", rationale: "Reviewed" }],
      tasks: [{ title: "Migrate billing", status: "open" as const }],
      conventions: [], entities: [], edges: [] };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: memberId, email: `${memberId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { tenantId, userId: ownerId, role: "owner" },
      { tenantId, userId: memberId, role: "member" }
    ] });
    try {
      await expect(writeUploadExtractedClaims({ tenantId, userId: memberId,
        artifactId: `art-${suffix}`, scope, extracted })).rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
      await expect(writeUploadExtractedClaims({ tenantId, userId: memberId,
        artifactId: `art-empty-${suffix}`, scope,
        extracted: { facts: [], decisions: [], tasks: [], conventions: [], entities: [], edges: [] } }))
        .rejects.toMatchObject({ code: "UNAUTHORIZED_SCOPE" });
      expect(await prisma.fact.count({ where: { tenantId } })).toBe(0);
      await writeUploadExtractedClaims({ tenantId, userId: ownerId,
        artifactId: `art-${suffix}`, scope, extracted });
      const state = await prisma.workingState.findUniqueOrThrow({ where: {
        tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event" }
      } });
      expect(state.version).toBe(1n);
      await writeUploadExtractedClaims({ tenantId, userId: ownerId,
        artifactId: `art-${suffix}`, scope, extracted });
      expect((await prisma.workingState.findUniqueOrThrow({ where: {
        tenantId_scopeType_scopeId_stateKey: { tenantId, scopeType: "org", scopeId: tenantId, stateKey: "last_event" }
      } })).version).toBe(1n);
    } finally {
      await prisma.vectorRecord.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.decision.deleteMany({ where: { tenantId } });
      await prisma.commitment.deleteMany({ where: { tenantId } });
      await prisma.task.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
    }
  });
});
