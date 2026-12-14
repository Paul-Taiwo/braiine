import { beforeAll, describe, expect, it, vi } from "vitest";

// Storage is an external boundary — stubbed so the indexing test needs no R2 creds.
vi.mock("@one-brain/storage", () => {
  const store = new Map<string, { body: string; contentType: string }>();
  return {
    putObject: vi.fn(async (key: string, body: Buffer | string, contentType: string) => {
      store.set(key, { body: body.toString(), contentType });
    }),
    getObject: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return item;
    }),
    getObjectBuffer: vi.fn(async (key: string) => {
      const item = store.get(key);
      if (!item) throw new Error(`stub storage: no object at ${key}`);
      return { body: Buffer.from(item.body), contentType: item.contentType };
    }),
    deleteObject: vi.fn(async (key: string) => {
      store.delete(key);
    })
  };
});

import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { createArtifact } from "./artifact.js";
import { processArtifactIndexJob } from "./artifact-index-queue.js";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("artifact index queue", () => {
  it("createArtifact with index:false defers; the job embeds and flips vectorized", async () => {
    const tenantId = `aidx-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const artifactId = `art_${randomUUID().slice(0, 12)}`;

    await createArtifact({
      id: artifactId,
      tenantId,
      name: "deferred.md",
      artifactType: "doc",
      mimeType: "text/markdown",
      content: "# Deferred\n\nIndexing happens in the worker now.",
      visibility: "private",
      scope: { scopeType: "individual", scopeId: "u1" },
      storedBy: "u1",
      index: false
    });

    const before = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
    expect(before?.vectorized).toBe(false);
    expect(before?.chunkCount).toBe(0);

    await processArtifactIndexJob({ data: { tenantId, artifactId } });

    const after = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
    expect(after?.vectorized).toBe(true);
    expect(after?.chunkCount).toBeGreaterThan(0);
    const vectors = await prisma.vectorRecord.findMany({
      where: { tenantId, sourceTable: "artifacts", sourceId: { startsWith: artifactId } }
    });
    expect(vectors.length).toBe(after?.chunkCount);
  }, 30_000);

  it("job for a missing or non-text artifact is a no-op", async () => {
    await expect(
      processArtifactIndexJob({ data: { tenantId: "nope", artifactId: "art_missing" } })
    ).resolves.toBeUndefined();
  });
});
