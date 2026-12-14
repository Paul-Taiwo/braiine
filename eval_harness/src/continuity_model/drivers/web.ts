import { TenantGuard } from "@one-brain/platform-api/auth/tenant-guard";
import type { ContentCacheService } from "@one-brain/platform-api/content-cache";
import {
  archiveKnowledgeItem,
  createKnowledgeItem,
  deleteKnowledgeItem,
  duplicateKnowledgeItem,
  moveKnowledgeItem,
  restoreKnowledgeItem,
  updateKnowledgeItem,
  updateKnowledgeTaskStatus
} from "@one-brain/platform-api/knowledge/mutations";
import { KnowledgeService } from "@one-brain/platform-api/knowledge/service";
import { PrismaService } from "@one-brain/platform-api/prisma";
import { tenantOf, writeScope, type ContinuityModel, type ModelRecord, type Op, type Principal, type RecordType } from "../model.js";
import { attempt } from "./outcome.js";
import { realScope, register, revisionFields, type DriverResult, type Fixture, type WriteOp } from "./fixture.js";

export type WebItem = Awaited<ReturnType<KnowledgeService["getItems"]>>["items"][number];

const handle = new PrismaService();
const service = new KnowledgeService(handle, {} as ContentCacheService);
const guard = new TenantGuard(handle);
const LIFECYCLE = { archive: archiveKnowledgeItem, restore: restoreKnowledgeItem, delete: deleteKnowledgeItem };

function sessionTenant(fixture: Fixture, principal: Principal): string {
  return fixture.tenants[tenantOf(principal)];
}

function passTenantGuard(fixture: Fixture, principal: Principal): Promise<DriverResult> {
  const request = { sessionUser: { id: fixture.users[principal], tenantId: sessionTenant(fixture, principal) } };
  return attempt(() => guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as unknown as Parameters<TenantGuard["canActivate"]>[0]));
}

function revisionCommand(fixture: Fixture, model: ContinuityModel,
  op: Extract<Op, { type: "lifecycle" | "transfer" | "duplicate" }>): { operationId: string; expectedRevision: number } {
  const sent = JSON.stringify(["command", op]);
  const cached = fixture.commands.get(sent);
  if (cached) return cached;
  const command = { operationId: op.opKey, expectedRevision: model.records.get(op.target)?.revision ?? 0 };
  fixture.commands.set(sent, command);
  return command;
}

export async function webWrite(fixture: Fixture, op: WriteOp, existing: ModelRecord | null): Promise<DriverResult> {
  const admitted = await passTenantGuard(fixture, op.principal);
  if (admitted.outcome !== "ok") return admitted;
  const tenantId = sessionTenant(fixture, op.principal);
  const userId = fixture.users[op.principal];
  const record = op.record;
  const realId = fixture.ids.get(record.id);
  if (record.type === "task") {
    if (!realId && !op.expectedRevision) return { outcome: "unsupported", note: "web cannot create tasks" };
    if (op.expectedRevision === null) {
      return { outcome: "conflict", note: "web status schema rejects a change without expectedRevision" };
    }
    const expectedRevision = op.expectedRevision;
    const target = realId ?? `${fixture.run}-missing-${record.id}`;
    return attempt(() => updateKnowledgeTaskStatus(handle, target, tenantId,
      { status: record.status, expectedRevision, operationId: op.opKey }, undefined, userId));
  }
  if (record.type === "decision") return { outcome: "unsupported", note: "web cannot write decisions" };
  const retriedCreate = fixture.webCreates.has(op.opKey);
  if (!retriedCreate && ((existing && realId) || (op.expectedRevision !== null && op.expectedRevision > 0))) {
    const target = realId ?? `${fixture.run}-missing-${record.id}`;
    const input = record.type === "fact" ? { metadata: { value: record.value } } : { content: record.value };
    return attempt(() => updateKnowledgeItem(handle, target, record.type, tenantId, { ...input, ...revisionFields(op) },
      undefined, undefined, userId));
  }
  if (record.type === "fact" && record.expiring) return { outcome: "unsupported", note: "web cannot set validUntil" };
  const scope = realScope(fixture, writeScope(op.principal, op.scope));
  fixture.webCreates.add(op.opKey);
  let createdId: string | null = null;
  const result = await attempt(async () => {
    const created = await createKnowledgeItem(handle, tenantId, userId, {
      type: record.type, title: record.key, scopeType: scope.scopeType, scopeId: scope.scopeId, operationId: op.opKey,
      ...(record.type === "fact" ? { metadata: { value: record.value } } : { content: record.value })
    });
    createdId = created.id;
  });
  if (createdId) register(fixture, record.id, createdId);
  return result;
}

export async function webAction(fixture: Fixture, model: ContinuityModel,
  op: Extract<Op, { type: "lifecycle" | "transfer" | "duplicate" }>): Promise<DriverResult> {
  const admitted = await passTenantGuard(fixture, op.principal);
  if (admitted.outcome !== "ok") return admitted;
  const realId = fixture.ids.get(op.target) ?? `${fixture.run}-missing-${op.target}`;
  const type = op.targetType;
  const tenantId = sessionTenant(fixture, op.principal);
  const userId = fixture.users[op.principal];
  const command = revisionCommand(fixture, model, op);
  switch (op.type) {
    case "lifecycle":
      return attempt(() => LIFECYCLE[op.action](handle, realId, type, tenantId, undefined, userId, command));
    case "transfer": {
      const scope = realScope(fixture, writeScope(op.principal, op.to));
      return attempt(() => moveKnowledgeItem(handle, realId, type, tenantId, userId,
        scope.scopeType, scope.scopeId, undefined, command));
    }
    case "duplicate": {
      let copyId: string | null = null;
      const result = await attempt(async () => {
        copyId = (await duplicateKnowledgeItem(handle, realId, type, tenantId, userId, undefined, op.opKey)).id;
      });
      if (copyId) register(fixture, op.newId, copyId);
      return result;
    }
  }
}

export async function webList(fixture: Fixture, principal: Principal, type: RecordType): Promise<WebItem[]> {
  return (await service.getItems(sessionTenant(fixture, principal), fixture.users[principal], type,
    undefined, undefined, 1, 100)).items;
}
