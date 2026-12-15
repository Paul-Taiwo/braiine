import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import type { Claims } from "@one-brain/contracts";
import { ensureTenant, prisma, processConsolidationQueue, type ExtractedItemSets } from "@one-brain/ingest-service";
import { FakeAdapter } from "@one-brain/connectors";
import { server } from "@one-brain/ingest-service/server";
import { drainVectorOutbox } from "@one-brain/continuity-writes";
import { harnessNow, onHarnessClock } from "./harness-clock.js";
import {
  FACT_EXPIRY_MS,
  ROOTS,
  roleIn,
  scopeKey,
  sourceRefFor,
  type BootstrapConvention,
  type Claims as ModelClaims,
  type ConnectionName,
  type ContinuityModel,
  type ModelRecord,
  type Op,
  type Outcome,
  type Principal,
  type RootName,
  type Scope,
  type TenantName,
  type Unit
} from "../model.js";

export type DriverResult = { outcome: Outcome | "unsupported"; note: string | null };

export type Fixture = {
  run: string;
  tenants: Record<TenantName, string>;
  users: Record<Principal, string>;
  connections: Record<ConnectionName, string>;
  roots: Record<RootName, string>;
  adapters: Record<ConnectionName, FakeAdapter>;
  rootUnits: Map<RootName, Unit[]>;
  ids: Map<string, string>;
  logical: Map<string, string>;
  payloads: Map<string, Record<string, unknown>>;
  uploads: Map<string, string>;
  commands: Map<string, { operationId: string; expectedRevision: number }>;
  webCreates: Set<string>;
  bootstrap: BootstrapConvention[];
  baseUrl: string;
};

const PRINCIPAL_LIST: readonly Principal[] = ["owner", "admin", "member", "removedMember", "otherTenant"];
let listening: Promise<string> | null = null;

function ingestBaseUrl(): Promise<string> {
  listening ??= new Promise<string>((resolve) => {
    const handlers = server.listeners("request") as Array<(...args: unknown[]) => unknown>;
    server.removeAllListeners("request");
    for (const handler of handlers) {
      server.on("request", (...args: unknown[]) => onHarnessClock(async () => handler(...args)));
    }
    server.listen(0, () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
  return listening;
}

export async function closeIngestServer(): Promise<void> {
  if (!listening) return;
  listening = null;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

export async function createFixture(run: string): Promise<Fixture> {
  const tenants: Record<TenantName, string> = { t1: `${run}-t1`, t2: `${run}-t2` };
  const users = Object.fromEntries(PRINCIPAL_LIST.map((principal) => [principal, `${run}-${principal}`])) as Record<Principal, string>;
  for (const tenant of Object.values(tenants)) await ensureTenant(tenant);
  for (const principal of PRINCIPAL_LIST) {
    await prisma.user.create({ data: { id: users[principal], email: `${users[principal]}@model.test` } });
    for (const tenant of ["t1", "t2"] as const) {
      const role = roleIn(principal, tenant);
      if (role) await prisma.userTenantMembership.create({ data: { userId: users[principal], tenantId: tenants[tenant], role } });
    }
  }
  const connections: Record<ConnectionName, string> = { c1: `${run}-c1`, c2: `${run}-c2` };
  for (const id of Object.values(connections)) {
    await prisma.connection.create({ data: { id, tenantId: tenants.t1, kind: "fake", credentialsEncrypted: "model",
      createdBy: users.owner } });
  }
  const roots = Object.fromEntries((Object.keys(ROOTS) as RootName[]).map((root) => [root, `${run}-${root}`])) as Record<RootName, string>;
  for (const root of Object.keys(ROOTS) as RootName[]) {
    await prisma.syncRoot.create({ data: { id: roots[root], tenantId: tenants.t1,
      connectionId: connections[ROOTS[root].connection], externalId: ROOTS[root].externalId, title: root,
      rootType: "page", extractFacts: true } });
  }
  const starters = await prisma.convention.findMany({ where: { tenantId: tenants.t1 }, orderBy: { key: "asc" } });
  return {
    run, tenants, users, connections, roots,
    adapters: { c1: new FakeAdapter(), c2: new FakeAdapter() },
    rootUnits: new Map(),
    ids: new Map(), logical: new Map(), payloads: new Map(), uploads: new Map(), commands: new Map(), webCreates: new Set(),
    bootstrap: starters.map((row) => ({ key: row.key, value: row.value })),
    baseUrl: await ingestBaseUrl()
  };
}

export function claimsFor(fixture: Fixture, principal: Principal): Claims {
  const tenant = principal === "otherTenant" ? "t2" : "t1";
  const now = Math.floor(Date.now() / 1000);
  return { sub: fixture.users[principal], tenant_id: fixture.tenants[tenant],
    roles: [roleIn(principal, tenant) ?? "member"], scopes: ["brain.read", "brain.write"],
    iat: now, exp: now + 3600, jti: `${fixture.run}-${principal}-${now}` };
}

export function tokenFor(fixture: Fixture, principal: Principal): string {
  return jwt.sign(claimsFor(fixture, principal), process.env.JWT_SECRET ?? "dev-secret");
}

export function realScope(fixture: Fixture, scope: Scope): { scopeType: "individual" | "org"; scopeId: string } {
  return { scopeType: scope.scopeType,
    scopeId: scope.scopeType === "org" ? fixture.tenants[scope.tenant] : fixture.users[scope.scopeId as Principal] };
}

export function logicalScope(fixture: Fixture, tenantId: string, scopeType: string, scopeId: string): string {
  const tenant = (Object.keys(fixture.tenants) as TenantName[]).find((name) => fixture.tenants[name] === tenantId);
  const principal = PRINCIPAL_LIST.find((name) => fixture.users[name] === scopeId);
  if (!tenant) return `${tenantId}/${scopeType}:${scopeId}`;
  return scopeKey({ tenant, scopeType: scopeType === "org" ? "org" : "individual",
    scopeId: scopeType === "org" ? tenant : principal ?? scopeId });
}

export function realId(fixture: Fixture, logicalId: string): string {
  return fixture.ids.get(logicalId) ?? logicalId;
}

export function register(fixture: Fixture, logicalId: string, realId: string): void {
  fixture.ids.set(logicalId, realId);
  fixture.logical.set(realId, logicalId);
}

function sourceFilter(fixture: Fixture, record: ModelRecord): Record<string, unknown> {
  const authority = record.authority;
  if (record.type === "convention") {
    switch (record.source) {
      case "web-ui": return { source: "web-ui" };
      case "capture": return { source: "tool://brain_capture_event" };
      case "ingest": return { source: "ingest://text" };
      case "upload": return { source: { startsWith: "artifact://" } };
      case "system": return { source: "system" };
      default: return authority.kind === "connector"
        ? { source: `${record.sourceRef}#connection=${fixture.connections[authority.connection]}` } : {};
    }
  }
  return authority.kind === "connector"
    ? { storedBy: `connection:${fixture.connections[authority.connection]}`, sourceRef: record.sourceRef } : {};
}

export async function resolveIds(fixture: Fixture, model: ContinuityModel, touched: readonly string[]): Promise<void> {
  for (const logicalId of touched) {
    const record = model.records.get(logicalId);
    if (!record || fixture.ids.has(logicalId) || record.lifecycle === "deleted") continue;
    const tenantId = fixture.tenants[record.scope.tenant];
    const scope = realScope(fixture, record.scope);
    const mapped = [...fixture.logical.keys()];
    const where = { tenantId, ...scope, id: { notIn: mapped }, ...sourceFilter(fixture, record) };
    const row = record.type === "fact"
      ? await prisma.fact.findFirst({ where: { ...where, key: record.key }, orderBy: { createdAt: "desc" }, select: { id: true } })
      : record.type === "decision"
        ? await prisma.decision.findFirst({ where: { ...where, title: record.key }, orderBy: { createdAt: "desc" }, select: { id: true } })
        : record.type === "task"
          ? await prisma.task.findFirst({ where: { ...where, title: record.key }, orderBy: { createdAt: "desc" }, select: { id: true } })
          : await prisma.convention.findFirst({ where: { ...where, key: record.key }, orderBy: { updatedAt: "desc" }, select: { id: true } });
    if (row) register(fixture, logicalId, row.id);
  }
}

export async function settleProjections(fixture: Fixture): Promise<void> {
  for (const tenantId of Object.values(fixture.tenants)) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await processConsolidationQueue({ tenantId });
      await drainVectorOutbox({ tenantId });
      const [projections, vectors] = await Promise.all([
        prisma.projectionJob.count({ where: { tenantId, status: { in: ["pending", "processing"] } } }),
        prisma.continuityOutbox.count({ where: { tenantId, queueName: "vector-index",
          status: { in: ["pending", "dispatching"] } } })
      ]);
      if (projections === 0 && vectors === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

export type WriteOp = Extract<Op, { type: "write" }>;

export function extractedFrom(claims: ModelClaims): ExtractedItemSets {
  return {
    facts: claims.facts.map((fact) => ({ key: fact.key, value: fact.value, confidence: 0.9 })),
    decisions: claims.decisions.map((decision) => ({ title: decision.title, rationale: decision.rationale })),
    tasks: claims.tasks.map((task) => ({ title: task.title, status: "open" as const })),
    conventions: claims.conventions.map((convention) => ({ key: convention.key, value: convention.value })),
    entities: [],
    edges: []
  };
}

export function recordPayload(fixture: Fixture, op: WriteOp): Record<string, unknown> {
  const sent = JSON.stringify([op.opKey, op.record, op.spoofConnector]);
  const cached = fixture.payloads.get(sent);
  if (cached) return cached;
  const payload = buildPayload(fixture, op);
  fixture.payloads.set(sent, payload);
  return payload;
}

function buildPayload(fixture: Fixture, op: WriteOp): Record<string, unknown> {
  const spoof = op.spoofConnector
    ? { storedBy: `connection:${fixture.connections.c1}`, sourceRef: sourceRefFor("doc-1") } : {};
  const record = op.record;
  const id = realId(fixture, record.id);
  switch (record.type) {
    case "fact":
      return { id, key: record.key, valueJson: { value: record.value }, ...spoof,
        ...(record.expiring ? { validUntil: new Date(harnessNow().getTime() + FACT_EXPIRY_MS).toISOString() } : {}) };
    case "decision":
      return { id, title: record.title, rationale: record.rationale, status: record.status, ...spoof };
    case "task":
      return { id, title: record.title, status: record.status, ...spoof };
    case "convention":
      return { id, key: record.key, value: record.value };
  }
}

export function revisionFields(op: WriteOp): { operationId: string; expectedRevision?: number } {
  return { operationId: op.opKey, ...(op.expectedRevision !== null ? { expectedRevision: op.expectedRevision } : {}) };
}

export function revisionNote(op: WriteOp, exists: boolean): string | null {
  if (!exists || op.record.type === "task") return null;
  return `${op.record.type} updates cannot carry expectedRevision on this entry point`;
}
