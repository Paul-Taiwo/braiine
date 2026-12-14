import { ContinuityWriteError } from "./errors.js";
import { prisma } from "@one-brain/db";
import { Prisma } from "@prisma/client";

export type Scope = { scopeType: "individual" | "org" | "project"; scopeId: string; projectId?: string | null };

export const connectionCapability = Symbol("connectionCapability");

export const trustedConnections = new WeakSet<object>();

export type ConnectionPrincipal = { kind: "connection"; connectionId: string; [connectionCapability]: true };

export type Principal =
  | { kind: "user" | "agent"; userId: string; agentId?: string }
  | ConnectionPrincipal;

export async function resolveConnectionPrincipal(tenantId: string, connectionId: string): Promise<ConnectionPrincipal> {
  const connection = await prisma.connection.findUnique({
    where: { id: connectionId }, select: { tenantId: true, status: true }
  });
  if (!connection || connection.tenantId !== tenantId || connection.status !== "active") {
    throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The connection is not active in this tenant");
  }
  const principal: ConnectionPrincipal = { kind: "connection", connectionId, [connectionCapability]: true };
  trustedConnections.add(principal);
  return principal;
}

export function scopeOf(row: { scopeType: string; scopeId: string; projectId: string | null }): Scope {
  return { scopeType: row.scopeType as Scope["scopeType"], scopeId: row.scopeId, projectId: row.projectId };
}

export function equalScope(a: Scope, b: Scope): boolean {
  return a.scopeType === b.scopeType && a.scopeId === b.scopeId && (a.projectId ?? null) === (b.projectId ?? null);
}

export async function authorizeScope(tx: Prisma.TransactionClient, principal: Principal, tenantId: string,
  scope: Scope | null, observedScope: Scope | null): Promise<void> {
  if (!scope) throw new ContinuityWriteError("INVALID_SCOPE", "A fact scope is required");
  if ((scope.scopeType === "org" && scope.scopeId !== tenantId)
    || (observedScope?.scopeType === "org" && observedScope.scopeId !== tenantId)) {
    throw new ContinuityWriteError("INVALID_SCOPE", "An organization scope must match its tenant");
  }
  if (principal.kind === "user" || principal.kind === "agent") {
    const rows = await tx.$queryRaw<Array<{ role: string; status: string }>>`
      SELECT m.role, u.status FROM user_tenant_memberships m
      JOIN users u ON u.id = m.user_id
      WHERE m.user_id = ${principal.userId} AND m.tenant_id = ${tenantId}
      FOR SHARE OF m
    `;
    const row = rows[0];
    if (!row || row.status !== "active") {
      throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The user has no active membership");
    }
    const scopes = [scope, ...(observedScope && !equalScope(scope, observedScope)
      ? [observedScope] : [])];
    for (const candidate of scopes) {
      if (candidate.scopeType === "individual" && candidate.scopeId === principal.userId) continue;
      if (candidate.scopeType === "org" && ["owner", "admin"].includes(row.role)) continue;
      if (candidate.scopeType === "project") continue;
      throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The user cannot write this scope");
    }
    return;
  }
  if (principal.kind === "connection") {
    if (!trustedConnections.has(principal)) {
      throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "A verified connection principal is required");
    }
    const rows = await tx.$queryRaw<Array<{ status: string; tenant_id: string }>>`
      SELECT status, tenant_id FROM connections
      WHERE id = ${principal.connectionId} FOR SHARE
    `;
    if (rows[0]?.tenant_id !== tenantId || rows[0]?.status !== "active"
      || scope.scopeType !== "org" || scope.scopeId !== tenantId
      || (observedScope && !equalScope(scope, observedScope))) {
      throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "The connection is not active in this scope");
    }
    return;
  }
  throw new ContinuityWriteError("UNAUTHORIZED_SCOPE", "Unsupported principal");
}

export async function authorizeWriteScope(tx: Prisma.TransactionClient, principal: Principal,
  tenantId: string, scope: Scope): Promise<void> {
  await authorizeScope(tx, principal, tenantId, scope, null);
}

export function actorId(principal: Principal): string {
  return principal.kind === "connection" ? `connection:${principal.connectionId}` : principal.userId;
}

export const CONNECTOR_FOLDER_KIND = "connector";

export function assertCanWriteFolder(principal: Principal,
  folder: { folderKind: string; createdBy: string } | null): void {
  if (folder?.folderKind !== CONNECTOR_FOLDER_KIND) return;
  if (principal.kind !== "connection") {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Synced folders are managed by their connection");
  }
  if (folder.createdBy !== actorId(principal)) {
    throw new ContinuityWriteError("CONNECTOR_OWNERSHIP_CONFLICT", "Another connection owns this synced folder");
  }
}
