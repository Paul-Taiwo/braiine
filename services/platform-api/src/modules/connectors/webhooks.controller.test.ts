import { beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prisma } from "@one-brain/db";
import { clearAdapters, registerAdapter, FakeAdapter } from "@one-brain/connectors";
import { ConnectorWebhooksController } from "./webhooks.controller.js";

const enqueue = vi.fn<(rootId: string, kind: string) => Promise<undefined>>(async () => undefined);
const fake = new FakeAdapter();
const controller = new ConnectorWebhooksController(
  { client: prisma } as never,
  { enqueueSyncRoot: enqueue } as never
);

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
  clearAdapters();
  registerAdapter(fake);
});

function req(body: unknown) {
  return { rawBody: Buffer.from(JSON.stringify(body)), headers: {} } as never;
}

describe("connector webhooks", () => {
  it("acknowledges the one-time verification_token post", async () => {
    const result = await controller.handle("fake", { verification_token: "secret" }, req({ verification_token: "secret" }));
    expect(result).toEqual({ ok: true });
  });

  it("rejects invalid signatures with 401", async () => {
    fake.webhookValid = false;
    await expect(
      controller.handle("fake", { workspaceId: "w", entityId: "e" }, req({ workspaceId: "w", entityId: "e" }))
    ).rejects.toThrow(/signature/i);
    fake.webhookValid = true;
  });

  it("routes a known entity to exactly its root; unknown entity fans out to connection roots", async () => {
    const tenantId = `wh-${randomUUID().slice(0, 8)}`;
    const workspaceId = `ws-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    const conn = await prisma.connection.create({
      data: {
        id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake",
        credentialsEncrypted: "x", createdBy: "u", externalWorkspaceId: workspaceId
      }
    });
    const rootA = await prisma.syncRoot.create({
      data: { id: `ra_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "root-a", title: "A", rootType: "page" }
    });
    const rootB = await prisma.syncRoot.create({
      data: { id: `rb_${randomUUID().slice(0, 6)}`, tenantId, connectionId: conn.id, externalId: "root-b", title: "B", rootType: "page" }
    });
    await prisma.syncedDocument.create({
      data: {
        id: `sd_${randomUUID().slice(0, 6)}`, tenantId, syncRootId: rootA.id,
        externalId: "page-known", externalRevision: "r1", artifactId: "art-x"
      }
    });

    enqueue.mockClear();
    await controller.handle("fake", { workspaceId, entityId: "page-known" }, req({ workspaceId, entityId: "page-known" }));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(rootA.id, "webhook");

    enqueue.mockClear();
    await controller.handle("fake", { workspaceId, entityId: "page-unknown" }, req({ workspaceId, entityId: "page-unknown" }));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map((c) => c[0]).sort()).toEqual([rootA.id, rootB.id].sort());

    const otherConn = await prisma.connection.create({
      data: {
        id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake",
        credentialsEncrypted: "x", createdBy: "u", externalWorkspaceId: `${workspaceId}-other`
      }
    });
    const otherRoot = await prisma.syncRoot.create({
      data: { id: `ro_${randomUUID().slice(0, 6)}`, tenantId, connectionId: otherConn.id, externalId: "root-o", title: "O", rootType: "page" }
    });
    await prisma.syncedDocument.create({
      data: {
        id: `sd_${randomUUID().slice(0, 6)}`, tenantId, syncRootId: otherRoot.id,
        externalId: "page-shared", externalRevision: "r1", artifactId: "art-o"
      }
    });
    enqueue.mockClear();
    await controller.handle("fake", { workspaceId, entityId: "page-shared" }, req({ workspaceId, entityId: "page-shared" }));
    expect(enqueue.mock.calls.map((c) => c[0])).not.toContain(otherRoot.id);

    await prisma.syncedDocument.create({
      data: {
        id: `sd_${randomUUID().slice(0, 6)}`, tenantId, syncRootId: rootB.id,
        externalId: "page-known", externalRevision: "r1", artifactId: "art-y"
      }
    });
    enqueue.mockClear();
    await controller.handle("fake", { workspaceId, entityId: "page-known" }, req({ workspaceId, entityId: "page-known" }));
    expect(enqueue.mock.calls.map((c) => c[0]).sort()).toEqual([rootA.id, rootB.id].sort());

    enqueue.mockClear();
    await controller.handle("fake", { workspaceId, entityId: "root-b" }, req({ workspaceId, entityId: "root-b" }));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(rootB.id, "webhook");
  });
});
