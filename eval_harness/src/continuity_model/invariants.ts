import {
  PRINCIPALS,
  collapse,
  readScope,
  scopeKey,
  writeScope,
  type ContinuityModel,
  type Op,
  type Principal,
  type ScopeChoice,
  type StepResult
} from "./model.js";
import { realScope, type DriverResult, type Fixture } from "./drivers/fixture.js";
import {
  decisionHistory,
  evidenceLinks,
  factHistory,
  readOrError,
  stateDiff,
  viewKey,
  type Observation,
  type ObservationNeeds,
  type ScopeObservation
} from "./observe.js";

export type InvariantName = "outcome" | "visibility" | "version" | "stateDiff" | "vectors" | "vectorScope" | "history" | "retry";
export const INVARIANTS: readonly InvariantName[] = ["outcome", "visibility", "version", "stateDiff", "vectors", "vectorScope",
  "history", "retry"];
export type Divergence = { invariant: InvariantName; detail: string };
export type StepContext = {
  fixture: Fixture;
  model: ContinuityModel;
  op: Op;
  result: StepResult;
  driver: DriverResult;
  before: Observation;
  after: Observation;
};

const HANDOFF_LIMITS = { tasks: 20, facts: 15, decisions: 10 };
const RESUME_TASK_LIMIT = 10;
const STATE_DIFF_PAGE = 50;
const CHOICES: readonly ScopeChoice[] = ["org", "self"];

export function needsFor(invariants: readonly InvariantName[]): ObservationNeeds {
  const has = (name: InvariantName) => invariants.includes(name);
  return {
    scopes: has("visibility") || has("version") || has("stateDiff") || has("retry"),
    search: has("visibility"),
    web: has("visibility") || has("retry"),
    vectors: has("vectors") || has("vectorScope"),
    revisions: has("history")
  };
}

function multisetDiff(expected: readonly string[], actual: readonly string[]): { missing: string[]; unexpected: string[] } {
  const remaining = [...actual];
  const missing: string[] = [];
  for (const item of expected) {
    const index = remaining.indexOf(item);
    if (index >= 0) remaining.splice(index, 1);
    else missing.push(item);
  }
  return { missing, unexpected: remaining };
}

function compareLimited(label: string, expected: readonly string[], actual: readonly string[], limit: number): string | null {
  const { missing, unexpected } = multisetDiff(expected, actual);
  const ok = expected.length <= limit
    ? missing.length === 0 && unexpected.length === 0
    : unexpected.length === 0 && actual.length === limit;
  return ok ? null : `${label}: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(unexpected)}`;
}

function scopeTarget(scope: string): { principal: Principal; choice: ScopeChoice } | null {
  const [tenant, local] = scope.split("/");
  if (tenant !== "t1") return null;
  if (local === "org:t1") return { principal: "owner", choice: "org" };
  const principal = local.replace("individual:", "") as Principal;
  return PRINCIPALS.includes(principal) ? { principal, choice: "self" } : null;
}

function checkOutcome(ctx: StepContext): string | null {
  if (ctx.driver.outcome === ctx.result.outcome) return null;
  return `model ${ctx.result.outcome}, real ${ctx.driver.outcome}${ctx.driver.note ? ` (${ctx.driver.note})` : ""}`;
}

function checkVisibility(ctx: StepContext): string | null {
  const problems: string[] = [];
  for (const principal of PRINCIPALS) {
    for (const choice of CHOICES) {
      const expected = ctx.model.scopeView(principal, choice);
      const actual = ctx.after.scopes.get(viewKey(principal, choice));
      const label = `${principal}|${choice}`;
      if (expected === "denied" || actual === "denied" || !actual) {
        if (expected !== actual) problems.push(`${label}: model ${expected === "denied" ? "denied" : "readable"}, real ${actual ?? "missing"}`);
        continue;
      }
      problems.push(...[
        compareLimited(`${label} resume tasks`, expected.openTasks, actual.resumeTasks, RESUME_TASK_LIMIT),
        compareLimited(`${label} handoff tasks`, expected.openTasks, actual.handoffTasks, HANDOFF_LIMITS.tasks),
        compareLimited(`${label} handoff facts`, expected.facts, actual.facts, HANDOFF_LIMITS.facts),
        compareLimited(`${label} handoff decisions`, expected.decisions, actual.decisions, HANDOFF_LIMITS.decisions),
        compareLimited(`${label} handoff conventions`, expected.conventions, actual.conventions, Infinity),
        compareLimited(`${label} resume conventions`, expected.conventions, actual.resumeConventions, Infinity)
      ].filter((problem): problem is string => problem !== null));
    }
    const hits = ctx.after.search.get(principal);
    const allowed = new Set(ctx.model.readable(principal).map((record) => record.id));
    if (hits && hits !== "denied") {
      for (const hit of hits) {
        const logical = ctx.fixture.logical.get(hit.id);
        if (!logical || !allowed.has(logical)) problems.push(`${principal} search returned ${hit.type} ${logical ?? hit.id} outside its visible set`);
      }
    } else if (hits === "denied" && ctx.model.scopeView(principal, "org") !== "denied") {
      problems.push(`${principal} search denied but model allows reads`);
    }
    const lists = ctx.after.web.get(principal);
    for (const [type, actual] of lists ?? []) {
      const problem = compareLimited(`${principal} web ${type}s`, ctx.model.webItems(principal, type), actual, 100);
      if (problem) problems.push(problem);
    }
  }
  return problems.length ? problems.join("\n") : null;
}

function checkVersion(ctx: StepContext): string | null {
  const problems: string[] = [];
  for (const principal of PRINCIPALS) {
    for (const choice of CHOICES) {
      const expected = ctx.model.scopeView(principal, choice);
      const actual = ctx.after.scopes.get(viewKey(principal, choice));
      if (expected === "denied" || !actual || actual === "denied") continue;
      if (expected.version !== actual.version) {
        problems.push(`${scopeKey(readScope(principal, choice))}: model v${expected.version}, real v${actual.version}`);
      }
    }
  }
  return problems.length ? [...new Set(problems)].join("\n") : null;
}

async function checkStateDiff(ctx: StepContext): Promise<string | null> {
  const problems: string[] = [];
  const expectedByScope = new Map<string, string[]>();
  for (const bump of ctx.result.bumps) expectedByScope.set(bump.scope, [...(expectedByScope.get(bump.scope) ?? []), ...bump.changes]);
  for (const principal of PRINCIPALS) {
    for (const choice of CHOICES) {
      const scope = scopeKey(readScope(principal, choice));
      const target = scopeTarget(scope);
      if (!target || target.principal !== principal) continue;
      const before = ctx.before.scopes.get(viewKey(principal, choice));
      const after = ctx.after.scopes.get(viewKey(principal, choice));
      if (!before || !after || before === "denied" || after === "denied") continue;
      const expected = expectedByScope.get(scope) ?? [];
      if (before.version === after.version) {
        if (expected.length) problems.push(`${scope}: model diff ${JSON.stringify(expected)}, real version did not move`);
        continue;
      }
      const actual = await stateDiff(ctx.fixture, principal, choice, before.version, after.version);
      const label = `${scope} v${before.version}..v${after.version}`;
      const problem = typeof actual === "string" ? `${label}: ${actual}`
        : compareLimited(label, expected, actual, STATE_DIFF_PAGE);
      if (problem) problems.push(`${problem} (model ${JSON.stringify([...expected].sort())}, real ${JSON.stringify(actual)})`);
    }
  }
  if (ctx.op.type === "capture" && ctx.result.outcome === "ok") {
    const scope = writeScope(ctx.op.principal, ctx.op.scope);
    const reader = scopeTarget(scopeKey(scope));
    if (reader) {
      const expected = ctx.model.traceLinks(scope, ctx.op.traceId);
      const actual = await evidenceLinks(ctx.fixture, reader.principal, reader.choice, ctx.op.traceId);
      if (expected !== actual) problems.push(`evidence trace ${ctx.op.traceId} in ${scopeKey(scope)}: model ${expected} links, real ${actual}`);
    }
  }
  return problems.length ? problems.join("\n") : null;
}

function checkVectors(ctx: StepContext, metadata: boolean): string | null {
  const problems: string[] = [];
  const rows = new Map<string, Observation["vectors"]>();
  for (const row of ctx.after.vectors) {
    const key = `${row.table}:${row.sourceId}`;
    rows.set(key, [...(rows.get(key) ?? []), row]);
  }
  const seen = new Set<string>();
  for (const record of ctx.model.records.values()) {
    if (record.type === "convention") continue;
    const realId = ctx.fixture.ids.get(record.id);
    if (!realId) {
      if (!metadata && record.lifecycle !== "deleted") problems.push(`${record.type} ${record.id} has no real counterpart`);
      continue;
    }
    const key = `${record.type}s:${realId}`;
    seen.add(key);
    const found = rows.get(key) ?? [];
    const expected = ctx.model.hasVector(record) ? 1 : 0;
    if (!metadata && found.length !== expected) {
      problems.push(`${record.type} ${record.id} (${record.lifecycle}${record.supersededBy ? ", superseded" : ""}): model ${expected} vector(s), real ${found.length}`);
      continue;
    }
    for (const row of found) {
      const scope = realScope(ctx.fixture, record.scope);
      const tenantId = ctx.fixture.tenants[record.scope.tenant];
      const tenantMismatch = row.tenantId !== tenantId;
      const scopeMismatch = (row.metadata.projectId ?? null) !== null
        || row.metadata.scopeType !== scope.scopeType || row.metadata.scopeId !== scope.scopeId;
      if (metadata ? scopeMismatch : tenantMismatch) {
        problems.push(`${record.type} ${record.id} vector carries tenant ${row.tenantId}, scope ${String(row.metadata.scopeType)}:${String(row.metadata.scopeId)}, project ${String(row.metadata.projectId ?? null)}; expected ${tenantId}, ${scope.scopeType}:${scope.scopeId}, null`);
      }
    }
  }
  for (const key of rows.keys()) {
    if (!metadata && !seen.has(key)) problems.push(`orphan vector ${key} has no live model record`);
  }
  return problems.length ? problems.join("\n") : null;
}

async function checkHistory(ctx: StepContext): Promise<string | null> {
  const problems: string[] = [];
  for (const id of ctx.result.touched) {
    const record = ctx.model.records.get(id);
    const realId = ctx.fixture.ids.get(id);
    if (!record || !realId) continue;
    const expected = ctx.model.history(record);
    const actual = collapse(ctx.after.revisions.get(`${record.type}:${realId}`) ?? []);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      problems.push(`${record.type} ${id} revisions: model ${JSON.stringify(expected)}, real ${JSON.stringify(actual)}`);
    }
    const reader = scopeTarget(scopeKey(record.scope));
    if (!reader) continue;
    if (record.type === "decision") {
      const read = await readOrError(() => decisionHistory(ctx.fixture, reader.principal, reader.choice, realId));
      const actualHistory = typeof read === "string" ? read : collapse(read);
      const expectedHistory = ctx.model.history(record, record.scope);
      if (JSON.stringify(actualHistory) !== JSON.stringify(expectedHistory)) {
        problems.push(`decision ${id} brain_decision_history: model ${JSON.stringify(expectedHistory)}, real ${JSON.stringify(actualHistory)}`);
      }
    }
    if (record.type === "fact" && record.lifecycle !== "deleted") {
      const expectedChain = ctx.model.factHistory(record.scope, record.key);
      const actualChain = await readOrError(() => factHistory(ctx.fixture, reader.principal, reader.choice, record.key));
      if (JSON.stringify(expectedChain) !== JSON.stringify(actualChain)) {
        problems.push(`fact key ${record.key} in ${scopeKey(record.scope)} brain_fact_history: model ${JSON.stringify(expectedChain)}, real ${JSON.stringify(actualChain)}`);
      }
    }
  }
  return problems.length ? problems.join("\n") : null;
}

function digest(observation: Observation): string {
  const scopes = [...observation.scopes.entries()].map(([key, view]) => [key, view === "denied" ? view
    : { ...view, facts: [...view.facts].sort(), decisions: [...view.decisions].sort(),
      handoffTasks: [...view.handoffTasks].sort(), resumeTasks: [...view.resumeTasks].sort(),
      conventions: [...view.conventions].sort(), resumeConventions: [...view.resumeConventions].sort() } satisfies ScopeObservation | "denied"]);
  const web = [...observation.web.entries()].map(([principal, lists]) =>
    [principal, [...lists.entries()].map(([type, items]) => [type, [...items].sort()])]);
  return JSON.stringify({ scopes, web });
}

function checkRetry(ctx: StepContext): string | null {
  if (!ctx.result.replayed) return null;
  const before = digest(ctx.before);
  const after = digest(ctx.after);
  return before === after ? null : `replaying ${"opKey" in ctx.op ? ctx.op.opKey : "op"} changed visible state:\nbefore ${before}\nafter  ${after}`;
}

export async function checkStep(ctx: StepContext, invariants: readonly InvariantName[]): Promise<Divergence | null> {
  const checks: Record<InvariantName, () => Promise<string | null> | string | null> = {
    outcome: () => checkOutcome(ctx),
    visibility: () => checkVisibility(ctx),
    version: () => checkVersion(ctx),
    stateDiff: () => checkStateDiff(ctx),
    vectors: () => checkVectors(ctx, false),
    vectorScope: () => checkVectors(ctx, true),
    history: () => checkHistory(ctx),
    retry: () => checkRetry(ctx)
  };
  for (const invariant of invariants) {
    const detail = await checks[invariant]();
    if (detail) return { invariant, detail };
  }
  return null;
}
