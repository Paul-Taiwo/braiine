import { deterministicEmbedding } from "@one-brain/embeddings";

export type Clock = () => number;
export type Principal = "owner" | "admin" | "member" | "removedMember" | "otherTenant";
export type Role = "owner" | "admin" | "member";
export type Entry = "mcp" | "ingestHttp" | "memoryEvent" | "queueProjection" | "upload" | "web";
export type ScopeChoice = "org" | "self";
export type RecordType = "fact" | "decision" | "task" | "convention";
export const FACT_EXPIRY_MS = 30_000;
const DUPLICATE_SIMILARITY = 0.92;
const DUPLICATE_CANDIDATE_LIMIT = 20;

export type Outcome = "ok" | "denied" | "conflict" | "invalid";
export type TenantName = "t1" | "t2";
export type ConnectionName = "c1" | "c2";
export type RootName = "r1" | "r2" | "r3";
export type Scope = { tenant: TenantName; scopeType: "individual" | "org"; scopeId: string };

export const PRINCIPALS: readonly Principal[] = ["owner", "admin", "member", "removedMember", "otherTenant"];
export const ROOTS: Record<RootName, { connection: ConnectionName; externalId: string }> = {
  r1: { connection: "c1", externalId: "root-a" },
  r2: { connection: "c1", externalId: "root-b" },
  r3: { connection: "c2", externalId: "root-c" }
};
export const HISTORICAL_DECISION_STATUSES: readonly string[] = ["archived", "rejected", "superseded"];

const MEMBERSHIPS: Record<TenantName, Partial<Record<Principal, Role>>> = {
  t1: { owner: "owner", admin: "admin", member: "member" },
  t2: { otherTenant: "owner" }
};

export type Claims = {
  facts: Array<{ key: string; value: string }>;
  decisions: Array<{ title: string; rationale: string }>;
  tasks: Array<{ title: string }>;
  conventions: Array<{ key: string; value: string }>;
};
export type Unit = { externalId: string; revision: string; claims: Claims };

export type RecordWrite =
  | { type: "fact"; id: string; key: string; value: string; expiring: boolean }
  | { type: "decision"; id: string; title: string; rationale: string; status: string }
  | { type: "task"; id: string; title: string; status: "open" | "blocked" | "done" }
  | { type: "convention"; id: string; key: string; value: string };

export type Op =
  | { type: "write"; entry: Entry; principal: Principal; scope: ScopeChoice; record: RecordWrite;
      expectedRevision: number | null; opKey: string; spoofConnector: boolean }
  | { type: "extract"; entry: "mcp" | "upload"; principal: Principal; scope: ScopeChoice; source: string;
      claims: Claims; opKey: string }
  | { type: "lifecycle"; action: "archive" | "restore" | "delete"; principal: Principal; target: string;
      targetType: RecordType; opKey: string }
  | { type: "transfer"; principal: Principal; target: string; targetType: RecordType; to: ScopeChoice; opKey: string }
  | { type: "duplicate"; principal: Principal; target: string; targetType: RecordType; newId: string; opKey: string }
  | { type: "capture"; principal: Principal; scope: ScopeChoice; traceId: string; opKey: string }
  | { type: "sync"; root: RootName; units: Unit[] }
  | { type: "advanceClock"; ms: number };

export type Authority =
  | { kind: "human"; principal: Principal }
  | { kind: "connector"; connection: ConnectionName }
  | { kind: "system" };

export type ModelRecord = {
  id: string;
  type: RecordType;
  scope: Scope;
  key: string;
  value: string;
  status: string;
  archivedFrom: string | null;
  lifecycle: "live" | "archived" | "deleted";
  supersededBy: string | null;
  supersedes: string | null;
  validUntil: number | null;
  revision: number;
  createdSeq: number;
  updatedSeq: number;
  authority: Authority;
  origin: ConnectionName | null;
  sourceRef: string | null;
  source: string;
  history: string[];
};

export type ScopeBump = { scope: string; version: number; changes: string[] };
export type StepResult = { outcome: Outcome; bumps: ScopeBump[]; replayed: boolean; touched: string[] };
export type ScopeView = { version: number; openTasks: string[]; facts: string[]; decisions: string[]; conventions: string[] };
export type BootstrapConvention = { key: string; value: string };

type Change = { scope: Scope; type: string; recordId: string | null };

export function scopeKey(scope: Scope): string {
  return `${scope.tenant}/${scope.scopeType}:${scope.scopeId}`;
}

export function tenantOf(principal: Principal): TenantName {
  return principal === "otherTenant" ? "t2" : "t1";
}

export function writeScope(principal: Principal, choice: ScopeChoice): Scope {
  return choice === "org"
    ? { tenant: "t1", scopeType: "org", scopeId: "t1" }
    : { tenant: "t1", scopeType: "individual", scopeId: principal };
}

export function readScope(principal: Principal, choice: ScopeChoice): Scope {
  const tenant = tenantOf(principal);
  return choice === "org"
    ? { tenant, scopeType: "org", scopeId: tenant }
    : { tenant, scopeType: "individual", scopeId: principal };
}

export function roleIn(principal: Principal, tenant: TenantName): Role | null {
  return MEMBERSHIPS[tenant][principal] ?? null;
}

export function sourceRefFor(externalId: string): string {
  return `source://fake/${externalId}`;
}

function sameScope(a: Scope, b: Scope): boolean {
  return scopeKey(a) === scopeKey(b);
}

function isHuman(authority: Authority): boolean {
  return authority.kind !== "connector";
}

export class ContinuityModel {
  readonly records = new Map<string, ModelRecord>();
  readonly versions = new Map<string, number>();
  readonly traces = new Map<string, number>();
  readonly possibleDuplicates = new Map<string, string>();
  private readonly openPossibleDuplicates = new Set<string>();
  private readonly embeddings = new Map<string, number[]>();
  private readonly receipts = new Map<string, { payload: string; result: StepResult }>();
  private readonly documents = new Map<string, { revision: string; claims: Claims; deleted: boolean }>();
  private readonly syncedRoots = new Set<RootName>();
  private readonly deletedClaims = new Set<string>();
  private readonly movedClaims = new Set<string>();
  private readonly documentGenerations = new Map<string, number>();
  private readonly claimGenerations = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private seq = 0;
  private pending: Change[] = [];
  private bumps: ScopeBump[] = [];
  private touched = new Set<string>();

  constructor(private readonly clock: Clock, bootstrap: readonly BootstrapConvention[]) {
    for (const tenant of ["t1", "t2"] as const) {
      for (const convention of bootstrap) {
        this.insert({
          id: `starter:${tenant}:${convention.key}`, type: "convention",
          scope: { tenant, scopeType: "org", scopeId: tenant }, key: convention.key, value: convention.value,
          status: "", authority: { kind: "system" }, sourceRef: null, source: "system"
        });
      }
    }
    this.pending = [];
    this.touched = new Set();
  }

  version(scope: Scope): number {
    return this.versions.get(scopeKey(scope)) ?? 0;
  }

  apply(op: Op): StepResult {
    this.bumps = [];
    this.pending = [];
    this.touched = new Set();
    const keyed = "opKey" in op && !(op.type === "extract" && op.entry === "mcp");
    const receiptKey = keyed ? `${"principal" in op ? op.principal : ""}|${op.opKey}` : null;
    const payload = JSON.stringify(op);
    if (receiptKey) {
      const receipt = this.receipts.get(receiptKey);
      if (receipt) {
        return receipt.payload === payload
          ? { ...receipt.result, bumps: [], replayed: true, touched: [] }
          : { outcome: "conflict", bumps: [], replayed: false, touched: [] };
      }
    }
    const outcome = this.dispatch(op);
    if (outcome === "ok") this.commit();
    this.pending = [];
    this.flagPossibleDuplicates();
    const result: StepResult = { outcome, bumps: this.bumps, replayed: false, touched: [...this.touched] };
    const commandStored = op.type === "write" && op.entry === "queueProjection"
      && this.canWrite(op.principal, writeScope(op.principal, op.scope));
    if (receiptKey && (outcome === "ok" || commandStored)) this.receipts.set(receiptKey, { payload, result });
    return result;
  }

  private dispatch(op: Op): Outcome {
    switch (op.type) {
      case "write": return this.write(op);
      case "extract": return this.extract(op);
      case "lifecycle": return this.lifecycle(op);
      case "transfer": return this.transfer(op);
      case "duplicate": return this.duplicate(op);
      case "capture": return this.capture(op);
      case "sync": return this.sync(op);
      case "advanceClock": return "ok";
    }
  }

  canWrite(principal: Principal, scope: Scope): boolean {
    const role = roleIn(principal, scope.tenant);
    if (!role) return false;
    if (scope.scopeType === "individual") return scope.scopeId === principal;
    return role === "owner" || role === "admin";
  }

  canRead(principal: Principal, scope: Scope): boolean {
    if (!roleIn(principal, scope.tenant)) return false;
    return scope.scopeType === "org" || scope.scopeId === principal;
  }

  isCurrentFact(record: ModelRecord): boolean {
    return record.type === "fact" && record.lifecycle === "live" && record.supersededBy === null
      && (record.validUntil === null || record.validUntil > this.clock());
  }

  private isLinkedFact(record: ModelRecord): boolean {
    return record.supersedes !== null || [...this.records.values()].some((other) =>
      other.supersedes === record.id && other.lifecycle !== "deleted");
  }

  hasVector(record: ModelRecord): boolean {
    return record.type !== "convention" && record.lifecycle === "live" && record.supersededBy === null;
  }

  isAgentVisible(record: ModelRecord): boolean {
    return record.type === "fact" ? this.isCurrentFact(record) : record.lifecycle === "live";
  }

  snapshot(record: ModelRecord): string {
    const scope = scopeKey(record.scope);
    if (record.lifecycle === "deleted") return `${scope}|tombstone`;
    switch (record.type) {
      case "fact": return `${scope}|${record.key}|${record.value}`;
      case "decision": return `${scope}|${record.key}|${record.value}|${record.status}`;
      case "task": return `${scope}|${record.key}|${record.status}`;
      case "convention": return `${scope}|${record.key}|${record.value}|${record.lifecycle}`;
    }
  }

  private insert(input: Omit<ModelRecord, "archivedFrom" | "lifecycle" | "supersededBy" | "supersedes" | "validUntil"
    | "revision" | "createdSeq" | "updatedSeq" | "history" | "origin"> & { validUntil?: number | null }): ModelRecord {
    const deleted = this.records.get(input.id)?.lifecycle === "deleted" ? this.records.get(input.id) : undefined;
    const record: ModelRecord = {
      archivedFrom: null, lifecycle: "live", supersededBy: null, supersedes: null, revision: deleted?.revision ?? 0,
      origin: input.authority.kind === "connector" ? input.authority.connection : null,
      createdSeq: ++this.seq, updatedSeq: this.seq, history: [...(deleted?.history ?? [])], ...input,
      validUntil: input.validUntil ?? null
    };
    this.records.set(record.id, record);
    this.touch(record);
    return record;
  }

  private touch(record: ModelRecord, scopes: Scope[] = [record.scope]): void {
    record.revision += 1;
    record.updatedSeq = ++this.seq;
    record.history.push(this.snapshot(record));
    this.touched.add(record.id);
    for (const scope of scopes) this.pending.push({ scope, type: record.type, recordId: record.id });
  }

  private commit(): void {
    const byScope = new Map<string, string[]>();
    for (const change of this.pending) {
      const key = scopeKey(change.scope);
      byScope.set(key, [...(byScope.get(key) ?? []), change.type]);
    }
    for (const [scope, changes] of byScope) {
      const version = (this.versions.get(scope) ?? 0) + 1;
      this.versions.set(scope, version);
      this.bumps.push({ scope, version, changes: [...changes].sort() });
    }
  }

  private embedding(text: string): number[] {
    let vector = this.embeddings.get(text);
    if (!vector) {
      vector = deterministicEmbedding(text);
      this.embeddings.set(text, vector);
    }
    return vector;
  }

  private similarity(left: string, right: string): number {
    const a = this.embedding(left);
    const b = this.embedding(right);
    return a.reduce((sum, value, index) => sum + value * b[index]!, 0);
  }

  private vectorText(record: ModelRecord): string {
    return record.type === "fact" ? `${record.key} ${JSON.stringify({ value: record.value })}`
      : `${record.key} ${record.value}`.trim();
  }

  private similarDecision(scope: Scope, title: string, rationale: string): ModelRecord | null {
    const text = `${title} ${rationale}`.trim();
    const candidates = [...this.records.values()]
      .filter((record) => record.type === "decision" && record.lifecycle === "live" && sameScope(record.scope, scope))
      .sort((a, b) => b.createdSeq - a.createdSeq);
    return candidates.find((record) => record.key === title && record.value === rationale)
      ?? candidates.map((record) => ({ record, similarity: this.similarity(text, this.vectorText(record)) }))
        .filter((candidate) => candidate.similarity >= DUPLICATE_SIMILARITY)
        .sort((a, b) => b.similarity - a.similarity)[0]?.record ?? null;
  }

  private flagPossibleDuplicates(): void {
    const unindexed = new Set(this.touched);
    for (const id of this.touched) {
      unindexed.delete(id);
      const source = this.records.get(id)!;
      if (!this.isCurrentFact(source)) continue;
      const candidates = [...this.records.values()]
        .filter((other) => other.id !== id && !unindexed.has(other.id) && this.isCurrentFact(other)
          && other.key !== source.key && sameScope(other.scope, source.scope))
        .map((other) => ({ other, similarity: this.similarity(this.vectorText(source), this.vectorText(other)) }))
        .filter((candidate) => candidate.similarity >= DUPLICATE_SIMILARITY)
        .sort((a, b) => b.similarity - a.similarity || b.other.createdSeq - a.other.createdSeq)
        .slice(0, DUPLICATE_CANDIDATE_LIMIT);
      let flagged = false;
      for (const { other } of candidates) {
        const [first, second] = [source, other].sort((a, b) => a.id.localeCompare(b.id));
        const pair = `${first!.id}|${second!.id}`;
        const revisions = `${first!.revision}|${second!.revision}`;
        if (this.possibleDuplicates.get(pair) === revisions) continue;
        this.possibleDuplicates.set(pair, revisions);
        this.openPossibleDuplicates.add(pair);
        flagged = true;
      }
      if (!flagged) continue;
      this.pending = [{ scope: source.scope, type: "fact", recordId: source.id }];
      this.commit();
      this.pending = [];
    }
  }

  private claimKey(record: ModelRecord): string | null {
    if (!record.origin || !record.sourceRef || record.type === "convention") return null;
    return `${record.type}|${record.sourceRef}|${record.origin}|${record.key}`;
  }

  private closePossibleDuplicates(record: ModelRecord): void {
    for (const pair of this.openPossibleDuplicates) {
      if (!pair.split("|").includes(record.id)) continue;
      this.openPossibleDuplicates.delete(pair);
      this.pending.push({ scope: record.scope, type: "fact", recordId: record.id });
    }
  }

  private flushDocument(): void {
    this.commit();
    this.pending = [];
  }

  private existing(id: string): ModelRecord | null {
    const record = this.records.get(id);
    return record && record.lifecycle !== "deleted" ? record : null;
  }

  private supersedeByKey(created: ModelRecord): void {
    const peers = [...this.records.values()]
      .filter((record) => record.id !== created.id && sameScope(record.scope, created.scope)
        && record.key === created.key && this.isCurrentFact(record)
        && (created.authority.kind !== "connector" || !isHuman(record.authority)))
      .sort((a, b) => b.createdSeq - a.createdSeq);
    for (const peer of peers) {
      peer.supersededBy = created.id;
      this.closePossibleDuplicates(peer);
      this.touch(peer);
    }
    if (peers[0]) created.supersedes = peers[0].id;
  }

  private write(op: Extract<Op, { type: "write" }>): Outcome {
    const record = op.record;
    const current = this.existing(record.id);
    if (op.entry === "web" && record.type === "task" && op.expectedRevision === null && this.records.has(record.id)) {
      return "conflict";
    }
    const scope = op.entry === "web" && current ? current.scope : writeScope(op.principal, op.scope);
    if (!this.canWrite(op.principal, scope)) return "denied";
    const authority: Authority = { kind: "human", principal: op.principal };
    const sourceRef = op.spoofConnector ? sourceRefFor("doc-1") : null;
    if (current && !this.canWrite(op.principal, current.scope)) return "denied";
    if (current && (current.type !== record.type || !sameScope(current.scope, scope))) return "conflict";
    if (!current && op.expectedRevision !== null && op.expectedRevision !== 0) {
      return op.entry === "web" ? "denied" : "conflict";
    }
    switch (record.type) {
      case "fact": {
        if (current) {
          if (op.expectedRevision !== null && op.expectedRevision !== current.revision) return "conflict";
          if (!this.isCurrentFact(current)) return "conflict";
          const validUntil = op.entry === "web" ? current.validUntil
            : record.expiring ? this.clock() + FACT_EXPIRY_MS : null;
          if (current.key === record.key && current.value === record.value
            && current.validUntil === validUntil) return "ok";
          if (op.expectedRevision === null) return "conflict";
          current.key = record.key;
          current.value = record.value;
          current.validUntil = validUntil;
          current.authority = authority;
          this.closePossibleDuplicates(current);
          this.touch(current);
          this.supersedeByKey(current);
          return "ok";
        }
        const created = this.insert({ id: record.id, type: "fact", scope, key: record.key, value: record.value,
          status: "", authority, sourceRef, source: "human",
          validUntil: record.expiring ? this.clock() + FACT_EXPIRY_MS : null });
        this.supersedeByKey(created);
        return "ok";
      }
      case "decision":
      case "task": {
        const title = record.title;
        const value = record.type === "decision" ? record.rationale : "";
        if (current) {
          if (op.expectedRevision !== current.revision) return "conflict";
          if (current.key === title && current.value === value && current.status === record.status
            && current.lifecycle === "live") return "ok";
          current.key = title;
          current.value = value;
          current.status = record.status;
          current.lifecycle = "live";
          current.archivedFrom = null;
          current.authority = authority;
          this.touch(current);
          return "ok";
        }
        this.insert({ id: record.id, type: record.type, scope, key: title, value, status: record.status,
          authority, sourceRef, source: "human" });
        return "ok";
      }
      case "convention": {
        const source = op.entry === "web" ? "web-ui" : "capture";
        const sameIdentity = current ?? [...this.records.values()].find((candidate) => candidate.type === "convention"
          && candidate.lifecycle !== "deleted" && sameScope(candidate.scope, scope)
          && candidate.key === record.key && candidate.source === source) ?? null;
        if (sameIdentity && !current && op.entry === "web") return "conflict";
        if (sameIdentity) {
          if (sameIdentity.value === record.value && sameIdentity.lifecycle === "live") return "ok";
          sameIdentity.value = record.value;
          if (op.entry !== "web") sameIdentity.lifecycle = "live";
          sameIdentity.authority = authority;
          this.touch(sameIdentity);
          return "ok";
        }
        this.insert({ id: record.id, type: "convention", scope, key: record.key, value: record.value,
          status: "", authority, sourceRef: null, source });
        return "ok";
      }
    }
  }

  private extract(op: Extract<Op, { type: "extract" }>): Outcome {
    const scope = writeScope(op.principal, op.scope);
    if (!this.canWrite(op.principal, scope)) return "denied";
    const authority: Authority = { kind: "human", principal: op.principal };
    const origin = op.entry === "mcp" ? `ing:${scopeKey(scope)}` : `doc:${op.source}`;
    if (op.entry === "upload") this.pending.push({ scope, type: "artifact", recordId: null });
    for (const fact of op.claims.facts) {
      const id = `${origin}:fact:${fact.key}`;
      const current = this.existing(id);
      if (current && !sameScope(current.scope, scope)) continue;
      if (current) {
        if (!this.isCurrentFact(current) || current.value === fact.value) continue;
        current.value = fact.value;
        this.touch(current);
        this.supersedeByKey(current);
        continue;
      }
      this.supersedeByKey(this.insert({ id, type: "fact", scope, key: fact.key, value: fact.value, status: "",
        authority, sourceRef: null, source: "extraction" }));
    }
    for (const decision of op.claims.decisions) {
      const id = `${origin}:decision:${decision.title}`;
      const current = this.existing(id);
      if (current && !sameScope(current.scope, scope)) continue;
      if (current) {
        if (current.lifecycle !== "live" || current.value === decision.rationale) continue;
        current.value = decision.rationale;
        this.touch(current);
        continue;
      }
      const similar = this.records.has(id) ? null : this.similarDecision(scope, decision.title, decision.rationale);
      if (similar) {
        this.pending.push({ scope, type: "decision", recordId: similar.id });
        continue;
      }
      this.insert({ id, type: "decision", scope, key: decision.title, value: decision.rationale, status: "open",
        authority, sourceRef: null, source: "extraction" });
    }
    for (const task of op.claims.tasks) {
      const id = `${origin}:task:${task.title}`;
      if (this.existing(id)) continue;
      this.insert({ id, type: "task", scope, key: task.title, value: "", status: "open",
        authority, sourceRef: null, source: "extraction" });
    }
    for (const convention of op.claims.conventions) {
      const id = `${origin}:convention:${convention.key}`;
      const current = this.existing(id);
      if (current && !sameScope(current.scope, scope)) continue;
      if (current) {
        if (current.lifecycle !== "live" || current.value === convention.value) continue;
        current.value = convention.value;
        this.touch(current);
        continue;
      }
      this.insert({ id, type: "convention", scope, key: convention.key, value: convention.value, status: "",
        authority, sourceRef: null, source: op.entry === "mcp" ? "ingest" : `upload:${op.source}` });
    }
    return "ok";
  }

  private mutable(principal: Principal, id: string, hidden: Outcome): ModelRecord | Outcome {
    if (Object.values(MEMBERSHIPS).every((members) => !members[principal])) return "denied";
    const record = this.existing(id);
    if (!record || !this.canRead(principal, record.scope)) return hidden;
    if (!this.canWrite(principal, record.scope)) return "denied";
    return record;
  }

  private lifecycle(op: Extract<Op, { type: "lifecycle" }>): Outcome {
    const record = this.mutable(op.principal, op.target, "denied");
    if (typeof record === "string") return record;
    const human: Authority = { kind: "human", principal: op.principal };
    switch (op.action) {
      case "archive": {
        if (record.lifecycle === "live" && record.type === "fact" && !this.isCurrentFact(record)) return "invalid";
        if (record.lifecycle !== "live") return "ok";
        record.lifecycle = "archived";
        record.archivedFrom = record.status;
        if (record.type === "decision" || record.type === "task") record.status = "archived";
        record.authority = human;
        this.closePossibleDuplicates(record);
        this.touch(record);
        return "ok";
      }
      case "restore": {
        if (record.lifecycle === "live" && record.type === "fact" && !this.isCurrentFact(record)) return "invalid";
        if (record.lifecycle !== "archived") return "ok";
        record.lifecycle = "live";
        record.authority = human;
        if (record.type === "decision" || record.type === "task") record.status = record.archivedFrom ?? "open";
        record.archivedFrom = null;
        this.touch(record);
        return "ok";
      }
      case "delete": {
        const claim = this.claimKey(record);
        if (claim) this.deletedClaims.add(claim);
        record.lifecycle = "deleted";
        for (const other of this.records.values()) {
          if (other.supersedes !== record.id || other.lifecycle === "deleted") continue;
          other.supersedes = null;
          this.touch(other);
        }
        this.closePossibleDuplicates(record);
        this.touch(record);
        return "ok";
      }
    }
  }

  private transfer(op: Extract<Op, { type: "transfer" }>): Outcome {
    const record = this.mutable(op.principal, op.target, "denied");
    if (typeof record === "string") return record;
    const destination = writeScope(op.principal, op.to);
    if (!this.canWrite(op.principal, destination)) return "denied";
    if (sameScope(record.scope, destination)) return "ok";
    if (record.type === "fact" && this.isLinkedFact(record)) return "conflict";
    if (record.type === "convention" && record.source !== "connector" && [...this.records.values()].some((candidate) =>
      candidate.type === "convention" && candidate.lifecycle !== "deleted" && sameScope(candidate.scope, destination)
      && candidate.key === record.key && candidate.source === record.source)) return "conflict";
    const source = record.scope;
    const claim = this.claimKey(record);
    if (claim && this.claimGenerations.has(record.id)) {
      this.movedClaims.add(`${claim}|${this.claimGenerations.get(record.id)}`);
    }
    this.closePossibleDuplicates(record);
    record.scope = destination;
    record.authority = { kind: "human", principal: op.principal };
    this.touch(record, [source, destination]);
    return "ok";
  }

  private duplicate(op: Extract<Op, { type: "duplicate" }>): Outcome {
    const record = this.mutable(op.principal, op.target, "denied");
    if (typeof record === "string") return record;
    const key = `${record.key} (copy)`;
    if (record.type === "convention" && [...this.records.values()].some((candidate) => candidate.type === "convention"
      && candidate.lifecycle !== "deleted" && sameScope(candidate.scope, record.scope)
      && candidate.key === key && candidate.source === "web-ui")) return "conflict";
    this.insert({ id: op.newId, type: record.type, scope: record.scope, key, value: record.value,
      status: record.type === "decision" || record.type === "task" ? record.archivedFrom ?? record.status : "",
      authority: { kind: "human", principal: op.principal }, sourceRef: null,
      source: record.type === "convention" ? "web-ui" : "human" });
    return "ok";
  }

  private capture(op: Extract<Op, { type: "capture" }>): Outcome {
    const scope = writeScope(op.principal, op.scope);
    if (!this.canWrite(op.principal, scope)) return "denied";
    const key = `${scopeKey(scope)}|${op.traceId}`;
    this.traces.set(key, (this.traces.get(key) ?? 0) + 1);
    this.pending.push({ scope, type: "event", recordId: null });
    return "ok";
  }

  private connectorRecord(type: RecordType, connection: ConnectionName, sourceRef: string, key: string): ModelRecord | null {
    return [...this.records.values()]
      .filter((record) => record.type === type && record.lifecycle !== "deleted" && record.sourceRef === sourceRef
        && record.key === key && record.authority.kind === "connector" && record.authority.connection === connection)
      .sort((a, b) => b.createdSeq - a.createdSeq)[0] ?? null;
  }

  private humanClaim(type: RecordType, scope: Scope, sourceRef: string, key: string): boolean {
    return [...this.records.values()].some((record) => record.type === type && record.lifecycle !== "deleted"
      && sameScope(record.scope, scope) && record.sourceRef === sourceRef && record.key === key
      && isHuman(record.authority));
  }

  private newClaimId(type: RecordType, connection: ConnectionName, sourceRef: string, key: string,
    documentGeneration: string): string {
    const base = `src:${type}:${connection}:${sourceRef}:${key}`;
    const generation = (this.generations.get(base) ?? 0) + 1;
    this.generations.set(base, generation);
    this.claimGenerations.set(`${base}#${generation}`, documentGeneration);
    return `${base}#${generation}`;
  }

  private writeClaims(connection: ConnectionName, sourceRef: string, claims: Claims, generation: string): void {
    const scope: Scope = { tenant: "t1", scopeType: "org", scopeId: "t1" };
    const authority: Authority = { kind: "connector", connection };
    const blocked = (type: RecordType, key: string) => this.humanClaim(type, scope, sourceRef, key)
      || this.deletedClaims.has(`${type}|${sourceRef}|${connection}|${key}`)
      || this.movedClaims.has(`${type}|${sourceRef}|${connection}|${key}|${generation}`);
    for (const fact of claims.facts) {
      const active = this.connectorRecord("fact", connection, sourceRef, fact.key);
      if (active && this.isCurrentFact(active)) {
        if (active.value === fact.value) continue;
        active.value = fact.value;
        this.closePossibleDuplicates(active);
        this.touch(active);
        this.supersedeByKey(active);
        continue;
      }
      if (blocked("fact", fact.key)) continue;
      const humanFact = [...this.records.values()].some((record) => sameScope(record.scope, scope)
        && record.key === fact.key && this.isCurrentFact(record) && isHuman(record.authority));
      if (humanFact) continue;
      this.supersedeByKey(this.insert({ id: this.newClaimId("fact", connection, sourceRef, fact.key, generation), type: "fact",
        scope, key: fact.key, value: fact.value, status: "", authority, sourceRef, source: "connector" }));
    }
    for (const decision of claims.decisions) {
      const active = this.connectorRecord("decision", connection, sourceRef, decision.title);
      if (active && active.lifecycle === "live") {
        if (active.value === decision.rationale) continue;
        active.value = decision.rationale;
        this.touch(active);
        continue;
      }
      if (blocked("decision", decision.title)) continue;
      this.insert({ id: this.newClaimId("decision", connection, sourceRef, decision.title, generation), type: "decision",
        scope, key: decision.title, value: decision.rationale, status: "open", authority, sourceRef, source: "connector" });
    }
    for (const task of claims.tasks) {
      const active = this.connectorRecord("task", connection, sourceRef, task.title);
      if (active && active.lifecycle === "live") continue;
      if (blocked("task", task.title)) continue;
      this.insert({ id: this.newClaimId("task", connection, sourceRef, task.title, generation), type: "task",
        scope, key: task.title, value: "", status: "open", authority, sourceRef, source: "connector" });
    }
    for (const convention of claims.conventions) {
      const id = `src:convention:${connection}:${sourceRef}:${convention.key}`;
      const current = this.existing(id);
      if (current) {
        if (isHuman(current.authority)) continue;
        if (current.value === convention.value && current.lifecycle === "live") continue;
        current.value = convention.value;
        current.lifecycle = "live";
        this.touch(current);
        continue;
      }
      if (this.records.get(id)?.lifecycle === "deleted") continue;
      this.insert({ id, type: "convention", scope, key: convention.key, value: convention.value, status: "",
        authority, sourceRef, source: "connector" });
    }
  }

  private retireClaims(connection: ConnectionName, sourceRef: string, keep: Claims): void {
    const kept: Record<RecordType, Set<string>> = {
      fact: new Set(keep.facts.map((item) => item.key)),
      decision: new Set(keep.decisions.map((item) => item.title)),
      task: new Set(keep.tasks.map((item) => item.title)),
      convention: new Set(keep.conventions.map((item) => item.key))
    };
    for (const record of [...this.records.values()]) {
      if (record.lifecycle !== "live" || record.sourceRef !== sourceRef || record.authority.kind !== "connector"
        || record.authority.connection !== connection || kept[record.type].has(record.key)) continue;
      if (record.type === "fact" && !this.isCurrentFact(record)) continue;
      record.lifecycle = "archived";
      record.archivedFrom = record.status;
      if (record.type === "decision" || record.type === "task") record.status = "archived";
      this.closePossibleDuplicates(record);
      this.touch(record);
    }
  }

  private siblingClaims(root: RootName, externalId: string): Claims {
    const connection = ROOTS[root].connection;
    const keep: Claims = { facts: [], decisions: [], tasks: [], conventions: [] };
    for (const [key, document] of this.documents) {
      const [otherRoot, otherExternalId] = key.split("|") as [RootName, string];
      if (otherRoot === root || otherExternalId !== externalId || document.deleted
        || ROOTS[otherRoot].connection !== connection) continue;
      keep.facts.push(...document.claims.facts);
      keep.decisions.push(...document.claims.decisions);
      keep.tasks.push(...document.claims.tasks);
      keep.conventions.push(...document.claims.conventions);
    }
    return keep;
  }

  private sync(op: Extract<Op, { type: "sync" }>): Outcome {
    const connection = ROOTS[op.root].connection;
    const seen = new Set(op.units.map((unit) => unit.externalId));
    const org: Scope = { tenant: "t1", scopeType: "org", scopeId: "t1" };
    if (!this.syncedRoots.has(op.root)) {
      this.syncedRoots.add(op.root);
      this.pending.push({ scope: org, type: "folder", recordId: null });
      this.flushDocument();
    }
    for (const unit of op.units) {
      const key = `${op.root}|${unit.externalId}`;
      const known = this.documents.get(key);
      if (known && !known.deleted && known.revision === unit.revision) continue;
      const sourceRef = sourceRefFor(unit.externalId);
      if (known?.deleted) this.documentGenerations.set(key, (this.documentGenerations.get(key) ?? 0) + 1);
      this.pending.push({ scope: org, type: "artifact", recordId: null });
      this.writeClaims(connection, sourceRef, unit.claims, `${key}#${this.documentGenerations.get(key) ?? 0}`);
      const siblings = this.siblingClaims(op.root, unit.externalId);
      this.retireClaims(connection, sourceRef, {
        facts: [...unit.claims.facts, ...siblings.facts],
        decisions: [...unit.claims.decisions, ...siblings.decisions],
        tasks: [...unit.claims.tasks, ...siblings.tasks],
        conventions: [...unit.claims.conventions, ...siblings.conventions]
      });
      this.documents.set(key, { revision: unit.revision, claims: unit.claims, deleted: false });
      this.flushDocument();
    }
    for (const [key, document] of this.documents) {
      const [root, externalId] = key.split("|") as [RootName, string];
      if (root !== op.root || document.deleted || seen.has(externalId)) continue;
      this.retireClaims(connection, sourceRefFor(externalId), this.siblingClaims(root, externalId));
      this.pending.push({ scope: org, type: "artifact", recordId: null });
      document.deleted = true;
      this.flushDocument();
    }
    return "ok";
  }

  private inScopes(record: ModelRecord, scopes: Scope[]): boolean {
    return scopes.some((scope) => sameScope(scope, record.scope));
  }

  scopeView(principal: Principal, choice: ScopeChoice): ScopeView | "denied" {
    const scope = readScope(principal, choice);
    if (!this.canRead(principal, scope)) return "denied";
    const own: Scope = { tenant: scope.tenant, scopeType: "individual", scopeId: principal };
    const records = [...this.records.values()];
    return {
      version: this.version(scope),
      openTasks: records.filter((record) => record.type === "task" && record.lifecycle === "live"
        && sameScope(record.scope, scope) && record.status !== "done").map((record) => `${record.key}|${record.status}`),
      facts: records.filter((record) => this.isCurrentFact(record) && this.inScopes(record, [scope, own]))
        .map((record) => `${record.key}|${record.value}`),
      decisions: records.filter((record) => record.type === "decision" && record.lifecycle === "live"
        && !HISTORICAL_DECISION_STATUSES.includes(record.status) && this.inScopes(record, [scope, own]))
        .map((record) => `${record.key}|${record.status}`),
      conventions: this.conventions(scope)
    };
  }

  conventions(scope: Scope): string[] {
    const org: Scope = { tenant: scope.tenant, scopeType: "org", scopeId: scope.tenant };
    const narrowness = (record: ModelRecord) => (sameScope(record.scope, scope) ? 0 : 1);
    const authority = (record: ModelRecord) => (isHuman(record.authority) ? 0 : 1);
    const winners = new Map<string, ModelRecord>();
    for (const record of this.records.values()) {
      if (record.type !== "convention" || record.lifecycle !== "live" || !this.inScopes(record, [scope, org])) continue;
      const current = winners.get(record.key);
      const better = !current || narrowness(record) < narrowness(current)
        || (narrowness(record) === narrowness(current) && (authority(record) < authority(current)
          || (authority(record) === authority(current) && record.updatedSeq > current.updatedSeq)));
      if (better) winners.set(record.key, record);
    }
    return [...winners.values()].map((record) => `${record.key}|${record.value}`);
  }

  readable(principal: Principal): ModelRecord[] {
    return [...this.records.values()].filter((record) => this.canRead(principal, record.scope)
      && this.isAgentVisible(record));
  }

  webItems(principal: Principal, type: RecordType): string[] {
    return this.readable(principal).filter((record) => record.type === type)
      .map((record) => `${record.scope.scopeType}:${record.scope.scopeId}|${record.key}`);
  }

  factHistory(scope: Scope, key: string): string[] {
    const candidates = [...this.records.values()]
      .filter((record) => record.type === "fact" && record.lifecycle !== "deleted" && sameScope(record.scope, scope)
        && record.key === key)
      .sort((a, b) => b.createdSeq - a.createdSeq);
    let current: ModelRecord | undefined = candidates.find((record) => this.isCurrentFact(record)) ?? candidates[0];
    const chain: string[] = [];
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(`${current.key}|${current.value}`);
      const next: ModelRecord | null = current.supersedes ? this.existing(current.supersedes) : null;
      current = next && sameScope(next.scope, scope) ? next : undefined;
    }
    return chain;
  }

  history(record: ModelRecord, scope?: Scope): string[] {
    const prefix = scope ? `${scopeKey(scope)}|` : "";
    return collapse(record.history.filter((entry) => entry.startsWith(prefix)));
  }

  traceLinks(scope: Scope, traceId: string): number {
    return this.traces.get(`${scopeKey(scope)}|${traceId}`) ?? 0;
  }
}

export function collapse(entries: readonly string[]): string[] {
  return entries.filter((entry, index) => index === 0 || entries[index - 1] !== entry);
}
