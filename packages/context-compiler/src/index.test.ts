import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { upsertFact } from "@one-brain/continuity-writes/test-fixtures";

beforeAll(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain";

  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL
    }
  });
}, 90_000);

describe("context compiler", () => {
  it("builds budget-aware packet", async () => {
    const { compileContextPacket } = await import("./index.js");

    const packet = await compileContextPacket({
      tenantId: "tenant-x",
      actorId: "actor-y",
      task: "summarize roadmap",
      scope: { channels: ["slack"] },
      budget: { maxTokens: 100, mode: "balanced" }
    });

    expect(packet.packetId).toContain("pkt_");
    expect(packet.summary).toContain("summarize roadmap");
    expect(packet.truncation.applied).toBeTypeOf("boolean");
    expect(packet.truncation.maxTokens).toBe(100);
    expect(packet.truncation.estimatedTokens).toBeTypeOf("number");
    expect(packet.conventions.length).toBeGreaterThan(0);
  });

  it("does not leak facts from another project into scoped packet", async () => {
    const { compileContextPacket } = await import("./index.js");
    const tenantId = `tenant-scope-${Date.now()}`;

    await upsertFact({
      id: `fact-foreign-${Date.now()}`,
      tenantId,
      key: "other-project.architecture",
      valueJson: { value: "foreign" },
      confidence: 0.95
    });

    const packet = await compileContextPacket({
      tenantId,
      actorId: "actor-z",
      task: "architecture",
      scope: { projectId: "jet-game", channels: [] },
      budget: { maxTokens: 300, mode: "balanced" }
    });

    const serialized = JSON.stringify(packet.facts).toLowerCase();
    expect(serialized).not.toContain("other-project.architecture");
  });

  it("does not include unscoped facts when channel filter is requested", async () => {
    const { compileContextPacket } = await import("./index.js");
    const tenantId = `tenant-channel-${Date.now()}`;

    await upsertFact({
      id: `fact-unscoped-${Date.now()}`,
      tenantId,
      key: "jet-game.notes",
      valueJson: { value: "should not pass channel filter" },
      confidence: 0.95,
      scope: { scopeType: "org", scopeId: tenantId, projectId: "jet-game" }
    });

    const packet = await compileContextPacket({
      tenantId,
      actorId: "actor-z",
      task: "notes",
      scope: { projectId: "jet-game", channels: ["slack"] },
      budget: { maxTokens: 300, mode: "balanced" }
    });

    expect(packet.facts.length).toBe(0);
  });
});
