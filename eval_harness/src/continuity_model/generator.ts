import {
  ContinuityModel,
  ROOTS,
  type BootstrapConvention,
  type Claims,
  type Entry,
  type ModelRecord,
  type Op,
  type Principal,
  type RecordWrite,
  type RootName,
  type ScopeChoice,
  type Unit
} from "./model.js";

export type Rng = {
  next: () => number;
  int: (max: number) => number;
  pick: <T>(items: readonly T[]) => T;
  chance: (probability: number) => boolean;
};

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { next, int, pick: (items) => items[int(items.length)], chance: (probability) => next() < probability };
}

const FACT_KEYS = ["billing.provider", "deploy.region", "release.owner", "support.channel", "pricing.tier"];
const DECISION_TITLES = ["Adopt postgres queue", "Retire legacy webhook", "Ship weekly digest", "Freeze schema drift"];
const TASK_TITLES = ["Migrate invoices export", "Review access policy", "Draft onboarding checklist", "Rotate signing keys"];
const CONVENTION_KEYS = ["review.required", "deploy.window", "resume.call_first"];
const VALUE_WORDS = ["harbor", "falcon", "meadow", "copper", "lantern", "glacier", "orchid", "summit"];
const DOCUMENTS = ["doc-1", "doc-2", "doc-3"];
const WRITE_ENTRIES: Record<RecordWrite["type"], readonly Entry[]> = {
  fact: ["mcp", "ingestHttp", "memoryEvent", "queueProjection", "web"],
  decision: ["mcp", "ingestHttp", "memoryEvent", "queueProjection"],
  task: ["mcp", "ingestHttp", "memoryEvent", "queueProjection", "web"],
  convention: ["web", "queueProjection"]
};
const PRINCIPAL_WEIGHTS: ReadonlyArray<[Principal, number]> = [
  ["owner", 30], ["admin", 20], ["member", 30], ["removedMember", 10], ["otherTenant", 10]
];

export const GENERATOR_CLOCK_START = Date.UTC(2026, 9, 16);
export type Channel = Entry | "connector" | "clock";
export const CHANNELS: readonly Channel[] = ["mcp", "ingestHttp", "memoryEvent", "queueProjection", "upload", "connector", "web", "clock"];

export function channelOf(op: Op): Channel {
  switch (op.type) {
    case "write":
    case "extract":
      return op.entry;
    case "lifecycle":
    case "transfer":
    case "duplicate":
      return "web";
    case "capture":
      return "mcp";
    case "sync":
      return "connector";
    case "advanceClock":
      return "clock";
  }
}

const WEB_COPY_AND_MOVE_TYPES = ["fact", "convention"] as const;

class Generator {
  private readonly model: ContinuityModel;
  private readonly ops: Op[] = [];
  private readonly documents = new Map<string, Unit>();
  private counter = 0;

  constructor(private readonly rng: Rng, bootstrap: readonly BootstrapConvention[],
    private readonly channels: readonly Channel[]) {
    this.model = new ContinuityModel(() => GENERATOR_CLOCK_START, bootstrap);
  }

  run(count: number): Op[] {
    while (this.ops.length < count) {
      const op = this.nextOp();
      if (!this.channels.includes(channelOf(op))) continue;
      this.model.apply(op);
      this.ops.push(op);
    }
    return this.ops;
  }

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}${this.counter}`;
  }

  private value(): string {
    return `${this.rng.pick(VALUE_WORDS)}-${10 + this.rng.int(90)}`;
  }

  private principal(): Principal {
    const total = PRINCIPAL_WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = this.rng.int(total);
    for (const [principal, weight] of PRINCIPAL_WEIGHTS) {
      if (roll < weight) return principal;
      roll -= weight;
    }
    return "owner";
  }

  private ownerOf(record: ModelRecord): { principal: Principal; scope: ScopeChoice } {
    if (this.rng.chance(0.2)) return { principal: this.principal(), scope: this.rng.pick(["org", "self"] as const) };
    if (record.scope.scopeType === "individual") {
      return { principal: record.scope.scopeId as Principal, scope: "self" };
    }
    return { principal: this.rng.pick(["owner", "admin"] as const), scope: "org" };
  }

  private existing(type?: ModelRecord["type"]): ModelRecord | null {
    const candidates = [...this.model.records.values()].filter((record) => record.lifecycle !== "deleted"
      && record.scope.tenant === "t1" && (!type || record.type === type));
    return candidates.length ? this.rng.pick(candidates) : null;
  }

  private nextOp(): Op {
    const roll = this.rng.next();
    if (roll < 0.06 && this.ops.length > 0) return this.retry();
    if (roll < 0.5) return this.write();
    if (roll < 0.58) return this.extract();
    if (roll < 0.72) return this.lifecycle();
    if (roll < 0.77) return this.transfer();
    if (roll < 0.81) return this.duplicate();
    if (roll < 0.85) return this.capture();
    if (roll < 0.99) return this.sync();
    return { type: "advanceClock", ms: 60_000 };
  }

  private retry(): Op {
    const keyed = this.ops.filter((op): op is Extract<Op, { opKey: string }> => "opKey" in op);
    if (keyed.length === 0) return this.write();
    const original = this.rng.pick(keyed);
    if (original.type === "write" && this.rng.chance(0.2)) {
      const record = original.record;
      const changed: RecordWrite = record.type === "fact" || record.type === "convention"
        ? { ...record, value: this.value() }
        : record.type === "decision" ? { ...record, rationale: this.value() } : { ...record, status: "blocked" };
      return { ...original, record: changed };
    }
    return original;
  }

  private write(): Op {
    const type = this.rng.pick(["fact", "fact", "decision", "task", "task", "convention"] as const);
    const target = this.rng.chance(0.4) ? this.existing(type) : null;
    const entry = this.rng.pick(WRITE_ENTRIES[type]);
    const opKey = this.id("op");
    if (target) {
      const { principal, scope } = this.ownerOf(target);
      const revisionRoll = this.rng.next();
      const expectedRevision = revisionRoll < 0.8 ? target.revision : revisionRoll < 0.9 ? target.revision - 1 : null;
      const record: RecordWrite = type === "fact"
        ? { type, id: target.id, key: target.key, value: this.value(), expiring: false }
        : type === "decision"
          ? { type, id: target.id, title: target.key, rationale: this.value(), status: this.rng.pick(["open", "accepted"]) }
          : type === "task"
            ? { type, id: target.id, title: target.key, status: this.rng.pick(["open", "blocked", "done"]) }
            : { type, id: target.id, key: target.key, value: this.value() };
      return { type: "write", entry: type === "convention" ? "web" : entry, principal, scope, record,
        expectedRevision, opKey, spoofConnector: false };
    }
    const principal = this.principal();
    const createEntry = type === "task" && entry === "web" ? "mcp" : entry;
    const crossTenantWeb = createEntry === "web" && principal === "otherTenant";
    const scope = crossTenantWeb ? "org" : this.rng.pick(["org", "self"] as const);
    const expiring = type === "fact" && entry !== "web" && this.rng.chance(0.1);
    const record: RecordWrite = type === "fact"
      ? { type, id: this.id("f"), key: expiring ? `expiring.${this.id("k")}` : this.rng.pick(FACT_KEYS), value: this.value(), expiring }
      : type === "decision"
        ? { type, id: this.id("d"), title: this.rng.pick(DECISION_TITLES), rationale: this.value(), status: "open" }
        : type === "task"
          ? { type, id: this.id("t"), title: this.rng.pick(TASK_TITLES), status: this.rng.pick(["open", "done"]) }
          : { type, id: this.id("c"), key: this.rng.pick(CONVENTION_KEYS), value: this.value() };
    return { type: "write", entry: createEntry, principal, scope, record, expectedRevision: null, opKey,
      spoofConnector: (createEntry === "mcp" || createEntry === "ingestHttp") && this.rng.chance(0.15) };
  }

  private claims(): Claims {
    const some = (items: readonly string[]) => items.filter(() => this.rng.chance(0.35));
    return {
      facts: some(FACT_KEYS).map((key) => ({ key, value: this.value() })),
      decisions: some(DECISION_TITLES).map((title) => ({ title, rationale: this.value() })),
      tasks: some(TASK_TITLES).map((title) => ({ title })),
      conventions: some(CONVENTION_KEYS).map((key) => ({ key, value: this.value() }))
    };
  }

  private extract(): Op {
    const principal = this.principal();
    const scope = this.rng.pick(["org", "self"] as const);
    return { type: "extract", entry: this.rng.pick(["mcp", "upload"] as const), principal, scope,
      source: `${principal}-${scope}-${this.rng.pick(["a", "b"])}`, claims: this.claims(), opKey: this.id("op") };
  }

  private lifecycle(): Op {
    const target = this.existing();
    if (!target) return this.write();
    return { type: "lifecycle", action: this.rng.pick(["archive", "archive", "restore", "delete"] as const),
      principal: this.ownerOf(target).principal, target: target.id, targetType: target.type, opKey: this.id("op") };
  }

  private transfer(): Op {
    const target = this.existing(this.rng.pick(WEB_COPY_AND_MOVE_TYPES));
    if (!target) return this.write();
    const principal = this.ownerOf(target).principal;
    return { type: "transfer", principal, target: target.id, targetType: target.type,
      to: target.scope.scopeType === "org" ? "self" : "org", opKey: this.id("op") };
  }

  private duplicate(): Op {
    const target = this.existing(this.rng.pick(WEB_COPY_AND_MOVE_TYPES));
    if (!target) return this.write();
    const prefix = { fact: "f", decision: "d", task: "t", convention: "c" }[target.type];
    return { type: "duplicate", principal: this.ownerOf(target).principal, target: target.id, targetType: target.type,
      newId: this.id(prefix), opKey: this.id("op") };
  }

  private capture(): Op {
    return { type: "capture", principal: this.principal(), scope: this.rng.pick(["org", "self"] as const),
      traceId: this.rng.pick(["trace-1", "trace-2"]), opKey: this.id("op") };
  }

  private sync(): Op {
    const root = this.rng.pick(Object.keys(ROOTS) as RootName[]);
    const connection = ROOTS[root].connection;
    const units: Unit[] = DOCUMENTS.filter(() => this.rng.chance(0.6)).map((externalId) => {
      const key = `${connection}|${externalId}`;
      const current = this.documents.get(key);
      if (current && this.rng.chance(0.4)) return current;
      const unit = { externalId, revision: this.id("rev"), claims: this.claims() };
      this.documents.set(key, unit);
      return unit;
    });
    return { type: "sync", root, units };
  }

}

export function generate(seed: number, count: number, bootstrap: readonly BootstrapConvention[],
  channels: readonly Channel[] = CHANNELS): Op[] {
  return new Generator(createRng(seed), bootstrap, channels).run(count);
}

export const SCENARIOS: Record<string, Op[]> = {
  "connector convention shadows a human org convention": [
    { type: "write", entry: "web", principal: "owner", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "convention", id: "c1", key: "review.required", value: "humans approve" } },
    { type: "sync", root: "r1", units: [{ externalId: "doc-1", revision: "rev1", claims: {
      facts: [], decisions: [], tasks: [], conventions: [{ key: "review.required", value: "connector approves" }] } }] }
  ],
  "fact supersession is one operation": [
    { type: "write", entry: "mcp", principal: "owner", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "fact", id: "f1", key: "billing.provider", value: "harbor-11", expiring: false } },
    { type: "write", entry: "mcp", principal: "owner", scope: "org", opKey: "op2", spoofConnector: false,
      expectedRevision: null, record: { type: "fact", id: "f2", key: "billing.provider", value: "falcon-22", expiring: false } }
  ],
  "a copy of a copy is flagged as a possible duplicate": [
    { type: "extract", entry: "upload", principal: "owner", scope: "self", source: "owner-self-a", opKey: "op1",
      claims: { facts: [{ key: "billing.provider", value: "copper-86" }], decisions: [], tasks: [], conventions: [] } },
    { type: "duplicate", principal: "owner", target: "doc:owner-self-a:fact:billing.provider", targetType: "fact",
      newId: "f2", opKey: "op2" },
    { type: "duplicate", principal: "owner", target: "f2", targetType: "fact", newId: "f3", opKey: "op3" }
  ],
  "moving a flagged copy closes its possible duplicates": [
    { type: "write", entry: "mcp", principal: "admin", scope: "self", opKey: "op1", spoofConnector: true,
      expectedRevision: null, record: { type: "fact", id: "f1", key: "support.channel", value: "summit-57",
        expiring: false } },
    { type: "duplicate", principal: "admin", target: "f1", targetType: "fact", newId: "f2", opKey: "op2" },
    { type: "duplicate", principal: "admin", target: "f2", targetType: "fact", newId: "f3", opKey: "op3" },
    { type: "transfer", principal: "admin", target: "f2", targetType: "fact", to: "org", opKey: "op4" }
  ],
  "an agent's repeated ingest brings back a task the agent's person deleted": [
    { type: "extract", entry: "mcp", principal: "admin", scope: "self", source: "admin-self-a", opKey: "op1",
      claims: { facts: [], decisions: [], tasks: [{ title: "Rotate signing keys" }], conventions: [] } },
    { type: "lifecycle", action: "delete", principal: "admin", target: "ing:t1/individual:admin:task:Rotate signing keys",
      targetType: "task", opKey: "op2" },
    { type: "extract", entry: "mcp", principal: "admin", scope: "self", source: "admin-self-a", opKey: "op1",
      claims: { facts: [], decisions: [], tasks: [{ title: "Rotate signing keys" }], conventions: [] } }
  ],
  "a connector does not recreate a claim a person moved out of the org": [
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev1", claims: {
      facts: [{ key: "release.owner", value: "summit-87" }], decisions: [], tasks: [], conventions: [] } }] },
    { type: "transfer", principal: "owner", target: "src:fact:c2:source://fake/doc-1:release.owner#1", targetType: "fact",
      to: "self", opKey: "op1" },
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev2", claims: {
      facts: [{ key: "release.owner", value: "meadow-88" }], decisions: [], tasks: [], conventions: [] } }] }
  ],
  "a returned document keeps syncing a claim another connection superseded": [
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev1", claims: {
      facts: [{ key: "release.owner", value: "summit-87" }], decisions: [], tasks: [], conventions: [] } }] },
    { type: "transfer", principal: "owner", target: "src:fact:c2:source://fake/doc-1:release.owner#1", targetType: "fact",
      to: "self", opKey: "op1" },
    { type: "sync", root: "r3", units: [] },
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev2", claims: {
      facts: [{ key: "release.owner", value: "glacier-72" }], decisions: [], tasks: [], conventions: [] } }] },
    { type: "sync", root: "r2", units: [{ externalId: "doc-2", revision: "rev3", claims: {
      facts: [{ key: "release.owner", value: "copper-81" }], decisions: [], tasks: [], conventions: [] } }] },
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev4", claims: {
      facts: [{ key: "release.owner", value: "meadow-88" }], decisions: [], tasks: [], conventions: [] } }] }
  ],
  "a web edit replaces the newest copy with its key": [
    { type: "write", entry: "mcp", principal: "admin", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "fact", id: "f1", key: "release.owner", value: "lantern-96", expiring: false } },
    { type: "duplicate", principal: "admin", target: "f1", targetType: "fact", newId: "f2", opKey: "op2" },
    { type: "duplicate", principal: "admin", target: "f1", targetType: "fact", newId: "f3", opKey: "op3" },
    { type: "write", entry: "web", principal: "admin", scope: "org", opKey: "op4", spoofConnector: false,
      expectedRevision: 1, record: { type: "fact", id: "f2", key: "release.owner (copy)", value: "glacier-81", expiring: false } },
    { type: "write", entry: "mcp", principal: "admin", scope: "org", opKey: "op5", spoofConnector: false,
      expectedRevision: 1, record: { type: "fact", id: "f1", key: "release.owner", value: "glacier-88", expiring: false } },
    { type: "duplicate", principal: "admin", target: "f1", targetType: "fact", newId: "f4", opKey: "op6" },
    { type: "write", entry: "web", principal: "admin", scope: "org", opKey: "op7", spoofConnector: false,
      expectedRevision: 2, record: { type: "fact", id: "f2", key: "release.owner (copy)", value: "summit-77", expiring: false } }
  ],
  "moving a superseded fact does not index it again": [
    { type: "write", entry: "mcp", principal: "admin", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "fact", id: "f1", key: "pricing.tier", value: "summit-66", expiring: false } },
    { type: "write", entry: "mcp", principal: "admin", scope: "org", opKey: "op2", spoofConnector: false,
      expectedRevision: null, record: { type: "fact", id: "f2", key: "pricing.tier", value: "falcon-53", expiring: false } },
    { type: "lifecycle", action: "delete", principal: "admin", target: "f2", targetType: "fact", opKey: "op3" },
    { type: "transfer", principal: "admin", target: "f1", targetType: "fact", to: "self", opKey: "op4" }
  ],
  "a person's upload recreates claims they moved out and then deleted": [
    { type: "extract", entry: "upload", principal: "owner", scope: "org", source: "owner-org-b", opKey: "op1",
      claims: { facts: [{ key: "deploy.region", value: "summit-26" }], decisions: [], tasks: [],
        conventions: [{ key: "resume.call_first", value: "falcon-70" }] } },
    { type: "transfer", principal: "owner", target: "doc:owner-org-b:fact:deploy.region", targetType: "fact",
      to: "self", opKey: "op2" },
    { type: "transfer", principal: "owner", target: "doc:owner-org-b:convention:resume.call_first",
      targetType: "convention", to: "self", opKey: "op3" },
    { type: "lifecycle", action: "delete", principal: "owner", target: "doc:owner-org-b:fact:deploy.region",
      targetType: "fact", opKey: "op4" },
    { type: "lifecycle", action: "delete", principal: "owner", target: "doc:owner-org-b:convention:resume.call_first",
      targetType: "convention", opKey: "op5" },
    { type: "extract", entry: "upload", principal: "owner", scope: "org", source: "owner-org-b", opKey: "op6",
      claims: { facts: [{ key: "deploy.region", value: "falcon-41" }], decisions: [], tasks: [],
        conventions: [{ key: "resume.call_first", value: "orchid-40" }] } }
  ],
  "a retried memory event for another person's decision is denied again": [
    { type: "write", entry: "memoryEvent", principal: "owner", scope: "self", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "decision", id: "d1", title: "Freeze schema drift", rationale: "harbor-96",
        status: "open" } },
    { type: "write", entry: "memoryEvent", principal: "admin", scope: "self", opKey: "op2", spoofConnector: false,
      expectedRevision: null, record: { type: "decision", id: "d1", title: "Freeze schema drift", rationale: "lantern-70",
        status: "accepted" } },
    { type: "write", entry: "memoryEvent", principal: "admin", scope: "self", opKey: "op2", spoofConnector: false,
      expectedRevision: null, record: { type: "decision", id: "d1", title: "Freeze schema drift", rationale: "lantern-70",
        status: "accepted" } }
  ],
  "a web task change without a revision is rejected before permission": [
    { type: "write", entry: "mcp", principal: "owner", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "task", id: "t1", title: "Draft onboarding checklist", status: "open" } },
    { type: "write", entry: "web", principal: "member", scope: "org", opKey: "op2", spoofConnector: false,
      expectedRevision: null, record: { type: "task", id: "t1", title: "Draft onboarding checklist", status: "open" } }
  ],
  "an uploaded decision matching an accepted one attaches as evidence": [
    { type: "write", entry: "mcp", principal: "admin", scope: "org", opKey: "op1", spoofConnector: false,
      expectedRevision: null, record: { type: "decision", id: "d1", title: "Ship weekly digest", rationale: "meadow-68",
        status: "accepted" } },
    { type: "extract", entry: "upload", principal: "owner", scope: "org", source: "owner-org-a", opKey: "op2",
      claims: { facts: [], decisions: [{ title: "Ship weekly digest", rationale: "meadow-68" }], tasks: [], conventions: [] } }
  ],
  "a removed document returns with its claims": [
    { type: "sync", root: "r3", units: [{ externalId: "doc-3", revision: "rev45", claims: {
      facts: [{ key: "billing.provider", value: "falcon-65" }, { key: "deploy.region", value: "orchid-66" }],
      decisions: [], tasks: [], conventions: [] } }] },
    { type: "advanceClock", ms: 60_000 },
    { type: "sync", root: "r3", units: [] },
    { type: "sync", root: "r3", units: [{ externalId: "doc-1", revision: "rev93", claims: {
      facts: [{ key: "deploy.region", value: "falcon-60" }], decisions: [], tasks: [], conventions: [] } },
    { externalId: "doc-3", revision: "rev45", claims: {
      facts: [{ key: "billing.provider", value: "falcon-65" }, { key: "deploy.region", value: "orchid-66" }],
      decisions: [], tasks: [], conventions: [] } }] }
  ]
};
