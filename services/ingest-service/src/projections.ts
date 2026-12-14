import { continuityNow, projectGenericCommand } from "@one-brain/continuity-writes";
import { prisma } from "@one-brain/db";
import { toJson } from "./db.js";
import { projectQueuedRecord } from "./command-projection.js";

export type EventLogRow = {
  id: string;
  tenant_id: string;
  scope_type: "individual" | "org";
  scope_id: string;
  project_id: string | null;
  workflow_id: string | null;
  entity_id: string | null;
  event_type: string;
  actor_id: string | null;
  source_ref: string | null;
  payload_json: Record<string, unknown>;
};

export function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function toScopeProjection(row: EventLogRow) {
  return {
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    projectId: row.project_id,
    workflowId: row.workflow_id,
    entityId: row.entity_id
  };
}

export async function projectWorkingState(row: EventLogRow): Promise<void> {
  if (!row.actor_id) throw new Error("PROJECTION_UNCERTAIN: Command actor is missing");
  await projectGenericCommand({ id: row.id, tenantId: row.tenant_id,
    principal: { kind: "user", userId: row.actor_id },
    scope: { scopeType: row.scope_type, scopeId: row.scope_id, projectId: row.project_id },
    eventType: row.event_type, payload: row.payload_json });
}

export async function projectEvidenceState(row: EventLogRow): Promise<void> {
  const links = await prisma.eventLink.findMany({
    where: { tenantId: row.tenant_id, eventId: row.id },
    orderBy: { createdAt: "desc" },
    select: { id: true, linkType: true, targetRef: true, linkedEventId: true, metadataJson: true }
  });

  const serializedLinks = links.map((link) => ({
    id: link.id,
    linkType: link.linkType,
    targetRef: link.targetRef,
    linkedEventId: link.linkedEventId,
    metadata: (link.metadataJson as Record<string, unknown>) ?? {}
  }));

  await prisma.evidenceState.upsert({
    where: { tenantId_eventId: { tenantId: row.tenant_id, eventId: row.id } },
    create: {
      tenantId: row.tenant_id,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      eventId: row.id,
      linksJson: toJson(serializedLinks),
      updatedAt: continuityNow()
    },
    update: {
      linksJson: toJson(serializedLinks),
      updatedAt: continuityNow()
    }
  });
}

export async function projectFactDecisionTask(row: EventLogRow): Promise<void> {
  await projectQueuedRecord({ id: row.id, tenantId: row.tenant_id,
    actorId: row.actor_id, eventType: row.event_type, sourceRef: row.source_ref,
    scope: { scopeType: row.scope_type, scopeId: row.scope_id, projectId: row.project_id },
    payload: row.payload_json, workflowId: row.workflow_id, entityId: row.entity_id });
}

export async function projectConventions(row: EventLogRow): Promise<void> {
  if (row.event_type !== "convention" && !row.event_type.startsWith("convention.")) return;
  await projectQueuedRecord({ id: row.id, tenantId: row.tenant_id,
    actorId: row.actor_id, eventType: row.event_type, sourceRef: row.source_ref,
    scope: { scopeType: row.scope_type, scopeId: row.scope_id, projectId: row.project_id },
    payload: row.payload_json, workflowId: row.workflow_id, entityId: row.entity_id });
}
