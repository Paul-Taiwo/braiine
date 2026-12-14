import { beforeAll, describe, expect, it, vi } from "vitest";

// Storage is an external boundary — stubbed so the pipeline test needs no R2 creds.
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
import { FakeAdapter } from "@one-brain/connectors";
import { hybridSearch } from "@one-brain/memory-core";
import { runSyncRoot } from "./connector-sync.js";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
});

describe("connector platform e2e", () => {
  it("synced content is retrievable via hybridSearch", async () => {
    const tenantId = `e2e-conn-${randomUUID().slice(0, 8)}`;
    await prisma.tenant.create({
      data: { id: tenantId, name: tenantId, trialEndsAt: new Date(Date.now() + 5 * 86_400_000) }
    });
    const connection = await prisma.connection.create({
      data: { id: `conn_${randomUUID().slice(0, 8)}`, tenantId, kind: "fake", credentialsEncrypted: "x", createdBy: "u1" }
    });
    const root = await prisma.syncRoot.create({
      data: {
        id: `root_${randomUUID().slice(0, 8)}`, tenantId, connectionId: connection.id,
        externalId: "root-1", title: "Product Docs", rootType: "page"
      }
    });
    const adapter = new FakeAdapter();
    adapter.setFixture("root-1", [
      {
        externalId: "prd-1",
        title: "Pricing PRD",
        revision: "r1",
        parentExternalId: null,
        markdown: "# Pricing PRD\n\nZorblatt pricing uses quantum flux discount tiers for enterprise walruses."
      }
    ]);

    await runSyncRoot({
      adapter,
      credentials: { accessToken: "t" },
      connection: { id: connection.id, tenantId, kind: "fake" },
      root: { id: root.id, externalId: "root-1", title: "Product Docs", extractFacts: false, folderId: null },
      runKind: "initial"
    });

    const results = await hybridSearch({
      tenantId,
      actorId: "u1",
      query: "quantum flux discount walruses",
      scope: { channels: [] },
      limit: 10
    });
    const hit = results.hits.find((h) => h.text.includes("quantum flux"));
    expect(hit).toBeTruthy();
    expect(hit?.citation).toBeTruthy();
  }, 30_000);
});
