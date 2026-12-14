import { dispatchToolCall } from "@one-brain/mcp-server";
import { prisma } from "@one-brain/ingest-service";
import { PRINCIPALS, readScope, type Principal, type RecordType, type ScopeChoice } from "./model.js";
import { classifyError } from "./drivers/outcome.js";
import { claimsFor, logicalScope, realScope, type Fixture } from "./drivers/fixture.js";
import { webList } from "./drivers/web.js";

export type ScopeObservation = {
  version: number;
  resumeTasks: string[];
  resumeConventions: string[];
  handoffTasks: string[];
  facts: string[];
  decisions: string[];
  historicalDecisions: string[];
  conventions: string[];
};
export type VectorRow = { table: string; sourceId: string; tenantId: string; metadata: Record<string, unknown> };
export type Observation = {
  scopes: Map<string, ScopeObservation | "denied">;
  search: Map<Principal, Array<{ id: string; type: string }> | "denied">;
  web: Map<Principal, Map<RecordType, string[]>>;
  vectors: VectorRow[];
  revisions: Map<string, string[]>;
};
export type ObservationNeeds = { scopes: boolean; search: boolean; web: boolean; vectors: boolean; revisions: boolean };

const CHOICES: readonly ScopeChoice[] = ["org", "self"];
const TOMBSTONE_CAPTURE_KIND = "delete";
const WEB_TYPES: readonly RecordType[] = ["fact", "decision", "task", "convention"];
const SEARCH_QUERY = "billing provider deploy region release owner support channel pricing tier adopt retire ship freeze "
  + "migrate review draft rotate harbor falcon meadow copper lantern glacier orchid summit";

type Row = Record<string, unknown>;

function rows(value: unknown, field: string): Row[] {
  const list = (value as Row)[field];
  return Array.isArray(list) ? (list as Row[]) : [];
}

function factValue(valueJson: unknown): string {
  const value = (valueJson as Row | null)?.value;
  return typeof value === "string" ? value : JSON.stringify(valueJson);
}

export function viewKey(principal: Principal, choice: ScopeChoice): string {
  return `${principal}|${choice}`;
}

export async function mcpRead(fixture: Fixture, principal: Principal, tool: string,
  input: Record<string, unknown>): Promise<unknown> {
  const tenant = readScope(principal, "org").tenant;
  const response = await dispatchToolCall({ tool, input: { tenantId: fixture.tenants[tenant], ...input } }, undefined,
    { claims: claimsFor(fixture, principal) });
  return response.output;
}

async function readOrDenied<T>(read: () => Promise<T>): Promise<T | "denied"> {
  try {
    return await read();
  } catch (error) {
    if (classifyError(error).outcome === "denied") return "denied";
    throw error;
  }
}

async function observeScope(fixture: Fixture, principal: Principal, choice: ScopeChoice): Promise<ScopeObservation | "denied"> {
  const scope = realScope(fixture, readScope(principal, choice));
  return readOrDenied(async () => {
    const resume = await mcpRead(fixture, principal, "brain_resume_state", { scope });
    const handoff = await mcpRead(fixture, principal, "brain_handoff_state", { scope });
    const decisions = rows(handoff, "recentDecisions").map((row) => ({ sig: `${row.title}|${row.status}`, status: String(row.status) }));
    const historical = new Set(["archived", "rejected", "superseded"]);
    return {
      version: Number(String((resume as Row).stateVersion).split(":v").at(-1)),
      resumeTasks: rows(resume, "openCommitments").map((row) => `${row.title}|${row.status}`),
      resumeConventions: rows(resume, "conventions").map((row) => `${row.key}|${row.value}`),
      handoffTasks: rows(handoff, "openCommitments").map((row) => `${row.title}|${row.status}`),
      facts: rows(handoff, "keyFacts").map((row) => `${row.key}|${factValue(row.valueJson)}`),
      decisions: decisions.filter((row) => !historical.has(row.status)).map((row) => row.sig),
      historicalDecisions: decisions.filter((row) => historical.has(row.status)).map((row) => row.sig),
      conventions: rows(handoff, "conventions").map((row) => `${row.key}|${row.value}`)
    };
  });
}

async function observeSearch(fixture: Fixture, principal: Principal): Promise<Array<{ id: string; type: string }> | "denied"> {
  return readOrDenied(async () => {
    const output = await mcpRead(fixture, principal, "brain_search", { query: SEARCH_QUERY, limit: 50 });
    return rows(output, "hits").filter((hit) => hit.type !== "event")
      .map((hit) => ({ id: String(hit.id), type: String(hit.type) }));
  });
}

async function observeWeb(fixture: Fixture, principal: Principal): Promise<Map<RecordType, string[]>> {
  const lists = new Map<RecordType, string[]>();
  for (const type of WEB_TYPES) {
    const items = await webList(fixture, principal, type);
    lists.set(type, items.map((item) => {
      const tenantId = item.scope.type === "org" ? item.scope.id : fixture.tenants[readScope(principal, "org").tenant];
      const scope = logicalScope(fixture, tenantId, item.scope.type, item.scope.id).split("/")[1];
      return `${scope}|${item.title}`;
    }));
  }
  return lists;
}

async function observeRevisions(fixture: Fixture): Promise<Map<string, string[]>> {
  const tenantIds = Object.values(fixture.tenants);
  const where = { tenantId: { in: tenantIds } };
  const scope = (row: { tenantId: string; scopeType: string; scopeId: string }) =>
    logicalScope(fixture, row.tenantId, row.scopeType, row.scopeId);
  const history = new Map<string, string[]>();
  const add = (key: string, entry: string) => history.set(key, [...(history.get(key) ?? []), entry]);
  const tombstone = (row: { captureKind: string }) => row.captureKind === TOMBSTONE_CAPTURE_KIND;
  for (const row of await prisma.factRevision.findMany({ where, orderBy: { captureSeq: "asc" } })) {
    add(`fact:${row.factId}`, tombstone(row) ? `${scope(row)}|tombstone` : `${scope(row)}|${row.key}|${factValue(row.valueJson)}`);
  }
  for (const row of await prisma.decisionRevision.findMany({ where, orderBy: { revision: "asc" } })) {
    add(`decision:${row.decisionId}`, tombstone(row) ? `${scope(row)}|tombstone`
      : `${scope(row)}|${row.title}|${row.rationale ?? ""}|${row.status}`);
  }
  for (const row of await prisma.taskRevision.findMany({ where, orderBy: { captureSeq: "asc" } })) {
    add(`task:${row.taskId}`, tombstone(row) ? `${scope(row)}|tombstone` : `${scope(row)}|${row.title}|${row.status}`);
  }
  for (const row of await prisma.conventionRevision.findMany({ where, orderBy: { captureSeq: "asc" } })) {
    add(`convention:${row.conventionId}`, tombstone(row) ? `${scope(row)}|tombstone`
      : `${scope(row)}|${row.key}|${row.value}|${row.archivedAt ? "archived" : "live"}`);
  }
  return history;
}

export async function observe(fixture: Fixture, needs: ObservationNeeds): Promise<Observation> {
  const observation: Observation = { scopes: new Map(), search: new Map(), web: new Map(), vectors: [], revisions: new Map() };
  for (const principal of PRINCIPALS) {
    if (needs.scopes) {
      for (const choice of CHOICES) observation.scopes.set(viewKey(principal, choice), await observeScope(fixture, principal, choice));
    }
    if (needs.search) observation.search.set(principal, await observeSearch(fixture, principal));
    if (needs.web && principal !== "removedMember") observation.web.set(principal, await observeWeb(fixture, principal));
  }
  if (needs.vectors) {
    observation.vectors = (await prisma.vectorRecord.findMany({
      where: { tenantId: { in: Object.values(fixture.tenants) }, sourceTable: { in: ["facts", "decisions", "tasks"] } },
      select: { sourceTable: true, sourceId: true, tenantId: true, metadataJson: true }
    })).map((row) => ({ table: row.sourceTable, sourceId: row.sourceId, tenantId: row.tenantId,
      metadata: (row.metadataJson ?? {}) as Record<string, unknown> }));
  }
  if (needs.revisions) observation.revisions = await observeRevisions(fixture);
  return observation;
}

export async function stateDiff(fixture: Fixture, principal: Principal, choice: ScopeChoice, from: number,
  to: number): Promise<string[] | string> {
  const scope = realScope(fixture, readScope(principal, choice));
  const prefix = `${scope.scopeType}:${scope.scopeId}:v`;
  return readOrError(async () => {
    const output = await mcpRead(fixture, principal, "brain_state_diff",
      { scope, fromVersion: `${prefix}${from}`, toVersion: `${prefix}${to}` });
    return rows(output, "changes").map((change) => String(change.note).split(":", 1)[0]).sort();
  });
}

export async function readOrError<T>(read: () => Promise<T>): Promise<T | string> {
  try {
    return await read();
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function factHistory(fixture: Fixture, principal: Principal, choice: ScopeChoice, key: string): Promise<string[]> {
  const output = await mcpRead(fixture, principal, "brain_fact_history",
    { scope: realScope(fixture, readScope(principal, choice)), factKey: key });
  return rows(output, "history").map((row) => `${row.key}|${factValue(row.valueJson)}`);
}

export async function decisionHistory(fixture: Fixture, principal: Principal, choice: ScopeChoice, id: string): Promise<string[]> {
  const scope = realScope(fixture, readScope(principal, choice));
  const output = await mcpRead(fixture, principal, "brain_decision_history", { scope, decisionId: id });
  const scopeName = logicalScope(fixture, fixture.tenants[readScope(principal, choice).tenant], scope.scopeType, scope.scopeId);
  return rows(output, "history").map((row) => row.captureKind === TOMBSTONE_CAPTURE_KIND ? `${scopeName}|tombstone`
    : `${scopeName}|${row.title}|${row.rationale ?? ""}|${row.status}`).reverse();
}

export async function evidenceLinks(fixture: Fixture, principal: Principal, choice: ScopeChoice, traceId: string): Promise<number> {
  const input = { scope: realScope(fixture, readScope(principal, choice)), traceId: `${fixture.run}-${traceId}` };
  let count = 0;
  let cursor: string | undefined;
  do {
    const output = await mcpRead(fixture, principal, "brain_evidence_trace", { ...input, ...(cursor ? { cursor } : {}) }) as Row;
    count += rows(output, "links").filter((link) => String(link.source).startsWith("event://")).length;
    cursor = typeof output.nextCursor === "string" ? output.nextCursor : undefined;
  } while (cursor);
  return count;
}
