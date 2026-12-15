import { hash } from "./hash.js";
import { CommitOptions, PreparedFact } from "../facts.js";
import { PreparedRecord, RecordKind } from "../records.js";
import { continuityNow } from "../clock.js";
import { Prisma } from "@prisma/client";
import { tagContinuityTransaction } from "./statement-tag.js";

export function factLockKeys(prepared: PreparedFact): string[] {
  const { operation, factId } = prepared;
  const keys = [`id:${factId}`, `operation:${operation.operationKey}`];
  if ("fact" in operation) {
    const scope = operation.fact.scope;
    keys.push(`key:${scope.scopeType}:${scope.scopeId}:${scope.projectId ?? ""}:${operation.fact.key}`);
    if (operation.kind === "fact.duplicate") keys.push(`id:${operation.sourceFactId}`);
    if (operation.fact.supersedesFactId) keys.push(`id:${operation.fact.supersedesFactId}`);
    if (operation.fact.linkedFactId) keys.push(`id:${operation.fact.linkedFactId}`);
  }
  for (const id of prepared.candidateIds) keys.push(`id:${id}`);
  return [...new Set(keys)].sort();
}

export async function lockRecords(tx: Prisma.TransactionClient, prepared: PreparedFact, options: CommitOptions): Promise<void> {
  await lockKeys(tx, prepared.tenantId, factLockKeys(prepared), options.onLock);
}

export type WriteLockKey = { namespace: "continuity"; tenantId: string; key: string };

export async function lockKeys(tx: Prisma.TransactionClient, tenantId: string,
  keys: Iterable<string>, onLock?: (key: string) => void): Promise<void> {
  const sorted = [...new Set(keys)].sort();
  await lockPreparedKeys(tx, sorted.map((key) => ({ namespace: "continuity", tenantId, key })), onLock);
}

export async function lockPreparedKeys(tx: Prisma.TransactionClient, locks: WriteLockKey[],
  onLock?: (key: string) => void): Promise<void> {
  await tagContinuityTransaction(tx);
  const unique = new Map<string, WriteLockKey>();
  for (const lock of locks) unique.set(`${lock.namespace}:${lock.tenantId}:${lock.key}`, lock);
  for (const lock of [...unique.values()].sort((left, right) =>
    `${left.namespace}:${left.tenantId}:${left.key}`.localeCompare(
      `${right.namespace}:${right.tenantId}:${right.key}`))) {
    onLock?.(lock.key);
    const id = hash([lock.namespace, lock.tenantId, lock.key]);
    await tx.factWriteLock.upsert({ where: { id }, create: { id, tenantId: lock.tenantId },
      update: { updatedAt: continuityNow() } });
  }
}

export async function lockRecord(tx: Prisma.TransactionClient, prepared: PreparedRecord): Promise<void> {
  const { kind, input, operationKey } = prepared;
  await lockKeys(tx, input.tenantId, [`${kind}:id:${input.id}`, `operation:${operationKey}`,
    ...(kind === "decision" ? [`decision:scope:${input.scope.scopeType}:${input.scope.scopeId}:${input.scope.projectId ?? ""}`] : [])]);
}

export async function lockRecordRow(tx: Prisma.TransactionClient, kind: RecordKind | "convention",
  tenantId: string, id: string): Promise<void> {
  if (kind === "decision") {
    await tx.$queryRaw`SELECT id FROM decisions WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
  } else if (kind === "task") {
    await tx.$queryRaw`SELECT id FROM tasks WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
  } else {
    await tx.$queryRaw`SELECT id FROM conventions WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
  }
}
