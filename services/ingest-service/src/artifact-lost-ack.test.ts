import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ loseAck: false }));

vi.mock("@one-brain/storage", () => {
  const objects = new Map<string, string>();
  return {
    putObject: vi.fn(async (key: string, value: string) => { objects.set(key, value); }),
    getObject: vi.fn(async (key: string) => {
      const body = objects.get(key);
      if (body === undefined) throw new Error("Object unavailable");
      return { body, contentType: "text/markdown" };
    }),
    deleteObject: vi.fn(async (key: string) => { objects.delete(key); }),
  };
});

vi.mock("@one-brain/continuity-writes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@one-brain/continuity-writes")>();
  return { ...actual, commitArtifactCreate: async (...args: Parameters<typeof actual.commitArtifactCreate>) => {
    const result = await actual.commitArtifactCreate(...args);
    if (fault.loseAck) throw new Error("COMMIT_ACK_LOST");
    return result;
  } };
});

import { prisma } from "@one-brain/db";
import { getObject } from "@one-brain/storage";
import { createArtifact } from "./artifact.js";

beforeAll(async () => {
  const { execSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("artifact commit acknowledgement", () => {
  it("does not delete an object referenced by a committed artifact", async () => {
    const tenantId = `lost-ack-${randomUUID().slice(0, 8)}`;
    const userId = `user-${randomUUID()}`;
    const artifactId = `art-${randomUUID()}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.test` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId, role: "owner" } });
    fault.loseAck = true;
    try {
      await expect(createArtifact({ id: artifactId, tenantId, name: "saved.md",
        artifactType: "doc", mimeType: "text/markdown", content: "Committed content",
        visibility: "private", scope: { scopeType: "individual", scopeId: userId },
        storedBy: userId, index: false })).rejects.toThrow("COMMIT_ACK_LOST");
      const row = await prisma.artifact.findUniqueOrThrow({ where: { tenantId_id: {
        tenantId, id: artifactId } } });
      expect((await getObject(row.storageKey)).body).toBe("Committed content");
    } finally {
      fault.loseAck = false;
    }
  });
});
