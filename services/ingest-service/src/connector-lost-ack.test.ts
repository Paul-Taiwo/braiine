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
  return { ...actual, commitConnectorArtifactDocument:
    async (...args: Parameters<typeof actual.commitConnectorArtifactDocument>) => {
      const result = await actual.commitConnectorArtifactDocument(...args);
      if (fault.loseAck) throw new Error("COMMIT_ACK_LOST");
      return result;
    } };
});

import { prisma } from "@one-brain/db";
import { FakeAdapter } from "@one-brain/connectors";
import { getObject } from "@one-brain/storage";
import { runSyncRoot } from "./connector-sync.js";

beforeAll(async () => {
  const { execSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("connector commit acknowledgement", () => {
  it("retains the object when the document commit succeeds but its acknowledgement is lost", async () => {
    const tenantId = `connector-ack-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const connection = await prisma.connection.create({ data: {
      id: `conn-${randomUUID()}`, tenantId, kind: "fake", credentialsEncrypted: "test", createdBy: "user"
    } });
    const root = await prisma.syncRoot.create({ data: {
      id: `root-${randomUUID()}`, tenantId, connectionId: connection.id,
      externalId: "root", title: "Root", rootType: "page"
    } });
    const adapter = new FakeAdapter();
    adapter.setFixture("root", [{ externalId: "doc", title: "Doc", revision: "one",
      parentExternalId: null, markdown: "# Committed document" }]);
    fault.loseAck = true;
    try {
      const result = await runSyncRoot({ adapter, credentials: { accessToken: "test" },
        connection: { id: connection.id, tenantId, kind: "fake" },
        root: { id: root.id, externalId: "root", title: "Root",
          extractFacts: false, folderId: null }, runKind: "manual" });
      expect(result.failed).toBe(1);
      const artifact = await prisma.artifact.findFirstOrThrow({ where: { tenantId } });
      expect((await getObject(artifact.storageKey)).body).toBe("# Committed document");
    } finally {
      fault.loseAck = false;
    }
  });
});
