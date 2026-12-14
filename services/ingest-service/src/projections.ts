import { prisma } from "@one-brain/db";
import { toJson } from "./db.js";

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

// projectWorkingState uses raw SQL because it needs an atomic version increment
// (version = working_state.version + 1) in a single ON CONFLICT DO UPDATE.
export async function projectWorkingState(row: EventLogRow): Promise<void> {
  const stateValue = JSON.stringify({
    eventId: row.id,
    eventType: row.event_type,
    actorId: row.actor_id,
    sourceRef: row.source_ref,
    scope: toScopeProjection(row),
    payload: row.payload_json,
    observedAt: new Date().toISOString()
  });

  await prisma.$executeRaw`
    INSERT INTO working_state (tenant_id, scope_type, scope_id, state_key, state_value, version, source_event_id)
    VALUES (${row.tenant_id}, ${row.scope_type}, ${row.scope_id}, 'last_event', ${stateValue}::jsonb, 1, ${row.id})
    ON CONFLICT (tenant_id, scope_type, scope_id, state_key)
    DO UPDATE SET
      state_value    = EXCLUDED.state_value,
      version        = working_state.version + 1,
      source_event_id = EXCLUDED.source_event_id,
      updated_at     = now()
  `;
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
      linksJson: toJson(serializedLinks)
    },
    update: {
      linksJson: toJson(serializedLinks),
      updatedAt: new Date()
    }
  });
}

export async function projectFactDecisionTask(row: EventLogRow): Promise<void> {
  const payload = asObject(row.payload_json);
  if (!payload) return;

  if (row.event_type === "fact" || row.event_type.startsWith("fact.")) {
    const key = typeof payload.key === "string" ? payload.key : null;
    const valueJson = asObject(payload.valueJson);
    if (key && valueJson) {
      const factId = typeof payload.id === "string" ? payload.id : `fact_${row.id}`;
      const validFrom = typeof payload.validFrom === "string" ? new Date(payload.validFrom) : null;
      const validUntil = typeof payload.validUntil === "string" ? new Date(payload.validUntil) : null;
      const supersedesFactId = typeof payload.supersedesFactId === "string" ? payload.supersedesFactId : null;

      await prisma.fact.upsert({
        where: { tenantId_id: { tenantId: row.tenant_id, id: factId } },
        create: {
          id: factId,
          tenantId: row.tenant_id,
          key,
          valueJson: toJson(valueJson),
          confidence: typeof payload.confidence === "number" ? payload.confidence : null,
          sourceRef: row.source_ref,
          storedBy: row.actor_id ?? "system",
          validFrom,
          validUntil,
          supersedesFactId,
          linkKind: supersedesFactId ? "supersedes" : null
        },
        update: {
          key,
          valueJson: toJson(valueJson),
          confidence: typeof payload.confidence === "number" ? payload.confidence : null,
          sourceRef: row.source_ref,
          storedBy: row.actor_id ?? "system",
          validFrom,
          validUntil,
          supersedesFactId,
          linkKind: supersedesFactId ? "supersedes" : null
        }
      });

      // Expire the superseded fact
      if (supersedesFactId) {
        await prisma.fact.updateMany({
          where: { id: supersedesFactId, tenantId: row.tenant_id },
          data: { validUntil: new Date() }
        });
      }
    }
  }

  if (row.event_type === "decision" || row.event_type.startsWith("decision.")) {
    const title = typeof payload.title === "string" ? payload.title : null;
    if (title) {
      const decisionId = typeof payload.id === "string" ? payload.id : `decision_${row.id}`;
      await prisma.decision.upsert({
        where: { tenantId_id: { tenantId: row.tenant_id, id: decisionId } },
        create: {
          id: decisionId,
          tenantId: row.tenant_id,
          title,
          rationale: typeof payload.rationale === "string" ? payload.rationale : null,
          ownerId: typeof payload.ownerId === "string" ? payload.ownerId : null,
          status: typeof payload.status === "string" ? payload.status : "open",
          sourceRef: row.source_ref,
          storedBy: row.actor_id ?? "system"
        },
        update: {
          title,
          rationale: typeof payload.rationale === "string" ? payload.rationale : null,
          ownerId: typeof payload.ownerId === "string" ? payload.ownerId : null,
          status: typeof payload.status === "string" ? payload.status : "open",
          sourceRef: row.source_ref,
          storedBy: row.actor_id ?? "system"
        }
      });
    }
  }

  if (row.event_type === "task" || row.event_type.startsWith("task.")) {
    const title = typeof payload.title === "string" ? payload.title : null;
    if (title) {
      const taskId = typeof payload.id === "string" ? payload.id : `task_${row.id}`;
      const status = typeof payload.status === "string" ? payload.status : "open";
      const dueAt = typeof payload.dueAt === "string" ? new Date(payload.dueAt) : null;

      await prisma.$transaction(async (tx) => {
        await tx.task.upsert({
          where: { tenantId_id: { tenantId: row.tenant_id, id: taskId } },
          create: {
            id: taskId,
            tenantId: row.tenant_id,
            title,
            assigneeId: typeof payload.assigneeId === "string" ? payload.assigneeId : null,
            status,
            dueAt,
            sourceRef: row.source_ref,
            storedBy: row.actor_id ?? "system"
          },
          update: {
            title,
            assigneeId: typeof payload.assigneeId === "string" ? payload.assigneeId : null,
            status,
            dueAt,
            sourceRef: row.source_ref,
            storedBy: row.actor_id ?? "system"
          }
        });

        await tx.commitment.upsert({
          where: { id: typeof payload.id === "string" ? payload.id : `commitment_${row.id}` },
          create: {
            id: typeof payload.id === "string" ? payload.id : `commitment_${row.id}`,
            tenantId: row.tenant_id,
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            projectId: row.project_id,
            workflowId: row.workflow_id,
            entityId: row.entity_id,
            title,
            status,
            ownerId: typeof payload.assigneeId === "string" ? payload.assigneeId : null,
            dueAt,
            sourceEventId: row.id,
            metadataJson: { taskId, eventType: row.event_type }
          },
          update: {
            title,
            status,
            ownerId: typeof payload.assigneeId === "string" ? payload.assigneeId : null,
            dueAt,
            sourceEventId: row.id,
            metadataJson: { taskId, eventType: row.event_type }
          }
        });
      });
    }
  }
}

export async function projectConventions(row: EventLogRow): Promise<void> {
  if (row.event_type !== "convention" && !row.event_type.startsWith("convention.")) return;
  const payload = asObject(row.payload_json);
  if (!payload) return;

  const key = typeof payload.key === "string" ? payload.key : null;
  const value = typeof payload.value === "string" ? payload.value : null;
  if (!key || !value) return;

  await prisma.convention.upsert({
    where: { tenantId_scopeType_scopeId_key: { tenantId: row.tenant_id, scopeType: row.scope_type, scopeId: row.scope_id, key } },
    create: {
      id: `conv_${row.id}`,
      tenantId: row.tenant_id,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      projectId: row.project_id,
      workflowId: row.workflow_id,
      entityId: row.entity_id,
      category: typeof payload.category === "string" ? payload.category : null,
      key,
      value,
      source: row.source_ref ?? `event://${row.id}`
    },
    update: {
      value,
      source: row.source_ref ?? `event://${row.id}`,
      category: typeof payload.category === "string" ? payload.category : null
    }
  });
}
