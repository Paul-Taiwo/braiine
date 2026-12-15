import { Prisma } from "@prisma/client";

export type ResourceDenial = { all: boolean; ids: string[] };
export type EventResourceDenials = Partial<Record<"event" | "fact" | "decision" | "task" | "convention" | "artifact" | "folder", ResourceDenial>>;
export type EventResourceAudience = { visibility: "org" | "project" | "private" | "hidden";
  ownerId?: string; projectId?: string };

const resourceTypes = ["fact", "decision", "task", "convention", "artifact", "folder"] as const;

export async function snapshotEventResourceAudience(tx: Prisma.TransactionClient, input: {
  tenantId: string; resourceType: "artifact" | "folder"; resourceId: string;
  scopeType: string; scopeId: string; actorId: string | null;
}): Promise<EventResourceAudience> {
  const { tenantId, resourceType, resourceId } = input;
  if (resourceType === "artifact") {
    const row = await tx.artifact.findUnique({ where: { tenantId_id: { tenantId, id: resourceId } },
      select: { visibility: true, storedBy: true, projectId: true, parsedMeta: true } });
    if (row) {
      const meta = row.parsedMeta && typeof row.parsedMeta === "object" && !Array.isArray(row.parsedMeta)
        ? row.parsedMeta as Record<string, unknown> : {};
      const visibility = row.visibility === "archived" ? meta.continuityArchiveVisibility : row.visibility;
      if (visibility === "org") return { visibility: "org" };
      if (visibility === "project" && row.projectId) {
        return { visibility: "project", projectId: row.projectId };
      }
      if (visibility === "private" && row.storedBy) {
        return { visibility: "private", ownerId: row.storedBy };
      }
      return { visibility: "hidden" };
    }
  } else {
    const row = await tx.knowledgeFolder.findFirst({ where: { tenantId, id: resourceId },
      select: { scopeType: true, scopeId: true } });
    if (row) {
      if (row.scopeType === "org") return { visibility: "org" };
      if (row.scopeType === "project") return { visibility: "project", projectId: row.scopeId };
      if (row.scopeType === "individual") return { visibility: "private", ownerId: row.scopeId };
      return { visibility: "hidden" };
    }
  }
  const previous = await tx.eventLog.findFirst({ where: { tenantId, resourceType, resourceId },
    orderBy: { createdAt: "desc" }, select: { provenanceJson: true } });
  const provenance = previous?.provenanceJson;
  const audience = provenance && typeof provenance === "object" && !Array.isArray(provenance)
    ? (provenance as Record<string, unknown>).resourceAudience : null;
  if (audience && typeof audience === "object" && !Array.isArray(audience)) {
    const candidate = audience as Record<string, unknown>;
    if (candidate.visibility === "hidden") return { visibility: "hidden" };
    if (candidate.visibility === "org") return { visibility: "org" };
    if (candidate.visibility === "project" && typeof candidate.projectId === "string") {
      return { visibility: "project", projectId: candidate.projectId };
    }
    if (candidate.visibility === "private" && typeof candidate.ownerId === "string") {
      return { visibility: "private", ownerId: candidate.ownerId };
    }
  }
  if (input.scopeType === "individual") return { visibility: "private", ownerId: input.scopeId };
  return input.actorId ? { visibility: "private", ownerId: input.actorId } : { visibility: "hidden" };
}

export async function eventResourceVisibilityWhere(
  _tenantId: string, actorId: string, projectId?: string | null
): Promise<Prisma.EventLogWhereInput> {
  const resourceScope: Prisma.EventLogWhereInput = {
    OR: [{ scopeType: "org" }, { scopeType: "individual", scopeId: actorId },
      ...(projectId ? [{ scopeType: "project", scopeId: projectId }] as Prisma.EventLogWhereInput[] : [])]
  };
  return { OR: [
    { resourceType: null },
    { resourceType: { notIn: ["artifact", "folder"] } },
    { resourceType: { in: ["artifact", "folder"] }, AND: [resourceScope, { OR: [
      { provenanceJson: { path: ["resourceAudience", "visibility"], equals: "org" } },
      { AND: [
        { provenanceJson: { path: ["resourceAudience", "visibility"], equals: "private" } },
        { provenanceJson: { path: ["resourceAudience", "ownerId"], equals: actorId } }
      ] },
      ...(projectId ? [{ AND: [
        { provenanceJson: { path: ["resourceAudience", "visibility"], equals: "project" } },
        { provenanceJson: { path: ["resourceAudience", "projectId"], equals: projectId } }
      ] }] as Prisma.EventLogWhereInput[] : [])
    ] }] }
  ] };
}

export function eventResourceVisibilitySql(actorId: string, projectId?: string | null): Prisma.Sql {
  return Prisma.sql`AND (
    resource_type IS NULL OR resource_type NOT IN ('artifact', 'folder')
    OR (resource_type IN ('artifact', 'folder')
      AND (scope_type = 'org' OR (scope_type = 'individual' AND scope_id = ${actorId})
        OR (scope_type = 'project' AND scope_id = ${projectId ?? null}))
      AND (provenance_json #>> '{resourceAudience,visibility}' = 'org'
        OR (provenance_json #>> '{resourceAudience,visibility}' = 'private'
          AND provenance_json #>> '{resourceAudience,ownerId}' = ${actorId})
        OR (provenance_json #>> '{resourceAudience,visibility}' = 'project'
          AND provenance_json #>> '{resourceAudience,projectId}' = ${projectId ?? null})))
  )`;
}

export function eventResourceAclWhere(denials: EventResourceDenials): Prisma.EventLogWhereInput {
  const blocked: Prisma.EventLogWhereInput[] = [];
  const pairBlocked: Prisma.EventLogWhereInput[] = [];
  for (const resourceType of resourceTypes) {
    const denial = denials[resourceType];
    if (denial?.all) blocked.push({ resourceType });
    else if (denial?.ids.length) blocked.push({ resourceType, resourceId: { in: denial.ids } });
  }
  if (denials.fact?.all) pairBlocked.push({
    eventType: { startsWith: "knowledge.fact_possible_duplicate_" }
  });
  else if (denials.fact?.ids.length) pairBlocked.push({
    eventType: { startsWith: "knowledge.fact_possible_duplicate_" },
    OR: denials.fact.ids.flatMap((id) => [
      { payloadJson: { path: ["factId"], equals: id } },
      { payloadJson: { path: ["candidateFactId"], equals: id } }
    ])
  });
  const resourceFilter: Prisma.EventLogWhereInput = blocked.length
    ? { OR: [{ resourceType: null }, { resourceId: null }, { NOT: { OR: blocked } }] }
    : {};
  return pairBlocked.length ? { AND: [resourceFilter, { NOT: { OR: pairBlocked } }] }
    : resourceFilter;
}

export function eventResourceAclSql(denials: EventResourceDenials): Prisma.Sql {
  const blocked: Prisma.Sql[] = [];
  if (denials.event?.all) return Prisma.sql`AND FALSE`;
  if (denials.event?.ids.length) blocked.push(Prisma.sql`(id = ANY(${denials.event.ids}::text[]))`);
  for (const resourceType of resourceTypes) {
    const denial = denials[resourceType];
    if (denial?.all) blocked.push(Prisma.sql`(resource_type = ${resourceType})`);
    else if (denial?.ids.length) {
      blocked.push(Prisma.sql`(resource_type = ${resourceType} AND resource_id = ANY(${denial.ids}::text[]))`);
    }
  }
  if (denials.fact?.all) blocked.push(Prisma.sql`
    starts_with(event_type, 'knowledge.fact_possible_duplicate_')`);
  else if (denials.fact?.ids.length) blocked.push(Prisma.sql`(
    starts_with(event_type, 'knowledge.fact_possible_duplicate_')
    AND (payload_json->>'factId' = ANY(${denials.fact.ids}::text[])
      OR payload_json->>'candidateFactId' = ANY(${denials.fact.ids}::text[])))`);
  return blocked.length
    ? Prisma.sql`AND NOT COALESCE((${Prisma.join(blocked, " OR ")}), FALSE)`
    : Prisma.empty;
}
