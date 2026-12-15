import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { ContinuityModel, type Op } from "./continuity_model/model.js";
import { execute } from "./continuity_model/drivers/index.js";
import { closeIngestServer, createFixture } from "./continuity_model/drivers/fixture.js";

const objects = vi.hoisted(() => new Map<string, string>());

vi.mock("@one-brain/storage", () => ({
  putObject: async (key: string, body: Buffer | string) => { objects.set(key, body.toString()); },
  getObject: async (key: string) => ({ body: objects.get(key) ?? "", contentType: "text/markdown" }),
  getObjectBuffer: async (key: string) => ({ body: Buffer.from(objects.get(key) ?? ""), contentType: "text/markdown" }),
  deleteObject: async (key: string) => { objects.delete(key); },
  getSignedUrl: async (key: string) => `memory://${key}`
}));

vi.mock("@one-brain/ingest-service/ingest", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  extractFromText: async (value: string) => JSON.parse(value)
}));

const container = process.env.CONTINUITY_SQL_AUDIT_CONTAINER;
const channels = ["mcp", "ingestHttp", "memoryEvent", "queueProjection", "upload", "connector", "web"] as const;
type Channel = typeof channels[number];
type AuditChannel = Channel | "rogue";

async function marker(channel: AuditChannel, edge: "start" | "end", tenantId: string): Promise<void> {
  await prisma.$executeRawUnsafe(`UPDATE tenants SET name = name WHERE id = $1 AND 'audit:${channel}:${edge}' = 'audit:${channel}:${edge}'`, tenantId);
}

function protectedStatements(logs: string, channel: AuditChannel): string[] {
  const start = logs.indexOf(`audit:${channel}:start`);
  const end = logs.indexOf(`audit:${channel}:end`, start);
  if (start < 0 || end < 0) throw new Error(`Missing statement-log markers for ${channel}`);
  const section = logs.slice(start, end);
  const entries = section.split(/(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
  return entries.filter((entry) =>
    /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+(?:"?\w+"?\.)?"?(?:facts|fact_revisions|decisions|decision_revisions|tasks|task_revisions|commitments|conventions|convention_revisions|artifacts|knowledge_folders|vector_records|event_log|working_state|working_state_revisions)"?\b/i.test(entry));
}

describe.skipIf(!container)("Postgres continuity statement boundary", () => {
  afterAll(async () => { await closeIngestServer(); });

  it("rejects an untagged protected write in the statement log", () => {
    const sample = [
      "2026-10-22 12:00:00 [1] [] LOG: statement: UPDATE tenants SET name=name WHERE 'audit:mcp:start' = 'audit:mcp:start'",
      "2026-10-22 12:00:01 [1] [] LOG: statement: INSERT INTO facts (id) VALUES ('f')",
      "2026-10-22 12:00:02 [1] [] LOG: statement: UPDATE tenants SET name=name WHERE 'audit:mcp:end' = 'audit:mcp:end'"
    ].join("\n");
    expect(protectedStatements(sample, "mcp").filter((entry) => !entry.includes("[one-brain/continuity-writes]")))
      .toHaveLength(1);
  });

  it("tags protected statements from all seven entry points", async () => {
    const fixture = await createFixture(`audit${randomUUID().replaceAll("-", "").slice(0, 12)}`);
    const model = new ContinuityModel(() => Date.now(), fixture.bootstrap);
    const writes = ["mcp", "ingestHttp", "memoryEvent", "queueProjection", "web"] as const;
    const operations: Array<[Channel, Op]> = writes.map((entry) => [entry, {
      type: "write", entry, principal: "owner", scope: "self",
      record: { type: "fact", id: `audit-${entry}-${randomUUID()}`, key: `audit.${entry}`,
        value: entry, expiring: false }, expectedRevision: null, opKey: randomUUID(), spoofConnector: false
    }]);
    operations.splice(4, 0, ["upload", { type: "extract", entry: "upload", principal: "owner", scope: "self",
      source: `audit-upload-${randomUUID()}`, opKey: randomUUID(),
      claims: { facts: [{ key: "audit.upload", value: "ready" }], decisions: [], tasks: [], conventions: [] } }]);
    operations.splice(5, 0, ["connector", { type: "sync", root: "r1", units: [{ externalId: "audit-doc",
      revision: "r1", claims: { facts: [{ key: "audit.connector", value: "ready" }],
        decisions: [], tasks: [], conventions: [] } }] }]);

    for (const [channel, op] of operations) {
      await marker(channel, "start", fixture.tenants.t1);
      const result = await execute(fixture, model, op);
      await marker(channel, "end", fixture.tenants.t1);
      expect(result.outcome, `${channel}: ${result.note}`).toBe("ok");
      model.apply(op);
    }
    const output = spawnSync("docker", ["logs", container!], { encoding: "utf8" });
    if (output.status !== 0) throw new Error(output.stderr);
    const logs = output.stdout + output.stderr;
    for (const channel of channels) {
      const statements = protectedStatements(logs, channel);
      expect(statements.length, `${channel} emitted no protected SQL`).toBeGreaterThan(0);
      expect(statements.filter((entry) => !entry.includes("[one-brain/continuity-writes]")), channel).toEqual([]);
    }
  }, 120_000);

  it("detects a real write that bypasses the module", async () => {
    const fixture = await createFixture(`rogue${randomUUID().replaceAll("-", "").slice(0, 12)}`);
    const tenantId = fixture.tenants.t1;
    await marker("rogue", "start", tenantId);
    await prisma.fact.create({ data: { id: `rogue-${randomUUID()}`, tenantId,
      scopeType: "org", scopeId: tenantId, key: "audit.rogue", valueJson: { value: "detected" } } });
    await marker("rogue", "end", tenantId);
    const output = spawnSync("docker", ["logs", container!], { encoding: "utf8" });
    if (output.status !== 0) throw new Error(output.stderr);
    const statements = protectedStatements(output.stdout + output.stderr, "rogue");
    expect(statements.some((entry) => !entry.includes("[one-brain/continuity-writes]"))).toBe(true);
  });
});
