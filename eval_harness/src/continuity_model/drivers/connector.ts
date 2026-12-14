import { prisma, runSyncRoot } from "@one-brain/ingest-service";
import { ROOTS, type Claims, type Op, type RootName, type Unit } from "../model.js";
import { extractedFrom, type DriverResult, type Fixture } from "./fixture.js";

export async function connectorSync(fixture: Fixture, op: Extract<Op, { type: "sync" }>): Promise<DriverResult> {
  const { connection, externalId } = ROOTS[op.root];
  const documents = new Map<string, Claims>();
  const toFake = (unit: Unit) => {
    const markdown = `# ${unit.externalId} ${unit.revision}`;
    documents.set(markdown, unit.claims);
    return { externalId: unit.externalId, title: unit.externalId, revision: unit.revision, parentExternalId: null, markdown };
  };
  fixture.rootUnits.set(op.root, op.units);
  for (const root of Object.keys(ROOTS) as RootName[]) {
    if (ROOTS[root].connection !== connection) continue;
    const units = (fixture.rootUnits.get(root) ?? [])
      .map((unit) => op.units.find((latest) => latest.externalId === unit.externalId) ?? unit);
    fixture.rootUnits.set(root, units);
    fixture.adapters[connection].setFixture(ROOTS[root].externalId, units.map(toFake));
  }
  const root = await prisma.syncRoot.findUniqueOrThrow({ where: { id: fixture.roots[op.root] } });
  const result = await runSyncRoot({
    adapter: fixture.adapters[connection],
    credentials: { accessToken: "model" },
    connection: { id: fixture.connections[connection], tenantId: fixture.tenants.t1, kind: "fake" },
    root: { id: root.id, externalId, title: root.title, extractFacts: true, folderId: root.folderId },
    runKind: "manual",
    extract: async (markdown) => extractedFrom(documents.get(markdown) ?? { facts: [], decisions: [], tasks: [], conventions: [] })
  });
  if (result.failed === 0) return { outcome: "ok", note: null };
  const run = await prisma.syncRun.findUniqueOrThrow({ where: { id: result.runId }, select: { errorMessage: true } });
  return { outcome: "conflict", note: `sync left ${result.failed} unit(s) unsynced: ${run.errorMessage}` };
}
