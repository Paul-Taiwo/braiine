import type { Claims } from "@one-brain/contracts";
import {
  ResumeStateInputSchema,
  ResumeStateOutputSchema,
  HandoffStateInputSchema,
  HandoffStateOutputSchema
} from "@one-brain/contracts";
import { listConventions, prisma } from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { profileRetentionDays, profileLimits, coerceScope } from "./helpers.js";

export function buildStateHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_resume_state": async (input) => {
      const safeInput = ResumeStateInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, scope, actorId, profile } = safeInput;
      const limits = profileLimits(profile);
      const retentionDays = profileRetentionDays(profile);

      const stateRow = await prisma.workingState.findFirst({
        where: { tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId, stateKey: "last_event" },
        select: { version: true, sourceEventId: true }
      });

      const minCreatedAt = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
      const scopedRecordLimit = Math.max(limits.facts, limits.decisions) * 4;

      const [commitments, events, conventions, scopedDecisions, scopedFacts] = await Promise.all([
        prisma.commitment.findMany({
          where: {
            tenantId,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            NOT: { status: "done" },
            updatedAt: { gte: minCreatedAt }
          },
          orderBy: { updatedAt: "desc" },
          take: limits.commitments,
          select: { id: true, title: true, status: true, ownerId: true }
        }),
        prisma.$queryRaw<Array<{ id: string; eventType: string; createdAt: string }>>`
          SELECT id, event_type AS "eventType",
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "createdAt"
          FROM event_log
          WHERE tenant_id = ${tenantId}
            AND scope_type = ${scope.scopeType}
            AND scope_id = ${scope.scopeId}
            AND event_type NOT LIKE 'tool_call.%'
            AND created_at >= now() - (${retentionDays} * interval '1 day')
          ORDER BY created_at DESC LIMIT ${limits.events}
        `,
        listConventions({ tenantId, scope }),
        prisma.decision.findMany({
          where: {
            tenantId,
            createdAt: { gte: minCreatedAt },
            ...(scope.projectId
              ? { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }
              : {})
          },
          orderBy: { createdAt: "desc" },
          take: scopedRecordLimit,
          select: { id: true }
        }),
        prisma.fact.findMany({
          where: {
            tenantId,
            updatedAt: { gte: minCreatedAt },
            AND: [{ OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] }],
            ...(scope.projectId
              ? { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }
              : {})
          },
          orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
          take: scopedRecordLimit,
          select: { id: true }
        })
      ]);

      const decisionIds = [...new Set(scopedDecisions.map((r) => r.id))];
      const factIds = [...new Set(scopedFacts.map((r) => r.id))];

      const syntheticEvents = events.length > 0
        ? events
        : [
            ...decisionIds.slice(0, 5).map((id) => ({
              id: `synthetic_decision_${id}`,
              eventType: "decision.updated",
              createdAt: new Date().toISOString()
            })),
            ...factIds.slice(0, 5).map((id) => ({
              id: `synthetic_fact_${id}`,
              eventType: "fact.updated",
              createdAt: new Date().toISOString()
            }))
          ];

      const gaps: string[] = [];
      if (commitments.length === 0 && syntheticEvents.length === 0 && decisionIds.length === 0 && factIds.length === 0)
        gaps.push("No prior activity found for this scope. This may be a new project.");
      if (conventions.length === 0)
        gaps.push("No conventions established. Consider defining working norms.");

      const version = stateRow?.version ?? 0n;
      const sourceEventId = stateRow?.sourceEventId ?? "none";

      return ResumeStateOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        stateVersion: `${scope.scopeType}:${scope.scopeId}#${sourceEventId}:v${version}`,
        summary: `Profile ${profile}: scope ${scope.scopeType}:${scope.scopeId}. ${commitments.length} open commitments, ${events.length} recent events, ${decisionIds.length} decisions, ${factIds.length} facts.`,
        openCommitments: commitments.map((r) => ({
          id: r.id,
          title: r.title,
          status: r.status,
          ownerId: r.ownerId
        })),
        recentEvents: syntheticEvents.map((r) => ({
          id: r.id,
          eventType: r.eventType,
          createdAt: r.createdAt
        })),
        conventions,
        gaps
      });
    },
    "brain_handoff_state": async (input) => {
      const safeInput = HandoffStateInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, scope, actorId, targetActorId, profile } = safeInput;
      const limits = profileLimits(profile);
      const retentionDays = profileRetentionDays(profile);

      const minCreatedAt = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
      const scopedRecordLimit = Math.max(limits.facts, limits.decisions) * 4;

      const scopedSourceRowsPromise = scope.projectId
        ? prisma.$queryRaw<Array<{ sourceTable: string; sourceId: string }>>`
            SELECT source_table AS "sourceTable", source_id AS "sourceId"
            FROM vector_records
            WHERE tenant_id = ${tenantId}
              AND source_table IN ('facts', 'decisions')
              AND COALESCE(metadata_json->>'projectId', '') = ${scope.projectId}
            ORDER BY vector_id DESC
            LIMIT ${scopedRecordLimit}
          `
        : prisma.$queryRaw<Array<{ sourceTable: string; sourceId: string }>>`
            SELECT source_table AS "sourceTable", source_id AS "sourceId"
            FROM vector_records
            WHERE tenant_id = ${tenantId}
              AND source_table IN ('facts', 'decisions')
            ORDER BY vector_id DESC
            LIMIT ${scopedRecordLimit}
          `;

      const [commitments, scopedSourceRows, events, conventions] = await Promise.all([
        prisma.commitment.findMany({
          where: {
            tenantId,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            NOT: { status: "done" },
            updatedAt: { gte: minCreatedAt }
          },
          orderBy: { updatedAt: "desc" },
          take: limits.commitments,
          select: { id: true, title: true, status: true, ownerId: true, dueAt: true }
        }),
        scopedSourceRowsPromise,
        prisma.$queryRaw<Array<{ id: string; eventType: string; actorId: string | null; createdAt: string }>>`
          SELECT id, event_type AS "eventType", actor_id AS "actorId",
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "createdAt"
          FROM event_log
          WHERE tenant_id = ${tenantId}
            AND scope_type = ${scope.scopeType}
            AND scope_id = ${scope.scopeId}
            AND event_type NOT LIKE 'tool_call.%'
            AND created_at >= now() - (${retentionDays} * interval '1 day')
          ORDER BY created_at DESC LIMIT ${limits.events}
        `,
        listConventions({ tenantId, scope })
      ]);

      const decisionIds = [...new Set(scopedSourceRows.filter((r) => r.sourceTable === "decisions").map((r) => r.sourceId))]
        .slice(0, scopedRecordLimit);
      const factIds = [...new Set(scopedSourceRows.filter((r) => r.sourceTable === "facts").map((r) => r.sourceId))]
        .slice(0, scopedRecordLimit);

      const [decisions, facts] = await Promise.all([
        decisionIds.length === 0
          ? Promise.resolve([])
          : prisma.decision.findMany({
              where: {
                tenantId,
                id: { in: decisionIds },
                createdAt: { gte: minCreatedAt }
              },
              orderBy: { createdAt: "desc" },
              take: limits.decisions,
              select: { id: true, title: true, rationale: true, status: true }
            }),
        factIds.length === 0
          ? Promise.resolve([])
          : prisma.fact.findMany({
              where: {
                tenantId,
                id: { in: factIds },
                AND: [{ OR: [{ confidence: null }, { confidence: { gte: 0.6 } }] }],
                OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
                updatedAt: { gte: minCreatedAt }
              },
              orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
              take: limits.facts,
              select: { id: true, key: true, valueJson: true, confidence: true, storedBy: true }
            })
      ]);

      const gaps: string[] = [];
      if (decisions.length === 0) gaps.push("No decisions recorded for this scope.");
      if (facts.length === 0) gaps.push("No facts stored — this may be a new scope.");
      if (conventions.length === 0) gaps.push("No conventions established.");
      if (commitments.length === 0 && events.length === 0)
        gaps.push("No prior activity found.");

      const summaryParts: string[] = [
        `Scope: ${scope.scopeType}:${scope.scopeId}`,
        `${commitments.length} open commitments`,
        `${decisions.length} decisions`,
        `${facts.length} facts`
      ];
      if (targetActorId) summaryParts.push(`Handoff target: ${targetActorId}`);

      return HandoffStateOutputSchema.parse({
        tenantId,
        actorId,
        targetActorId: targetActorId ?? null,
        scope,
        handoffVersion: `v${Date.now()}`,
        summary: summaryParts.join(". "),
        openCommitments: commitments.map((r) => ({
          id: r.id,
          title: r.title,
          status: r.status,
          ownerId: r.ownerId,
          dueAt: r.dueAt?.toISOString() ?? null
        })),
        recentDecisions: decisions.map((r) => ({
          id: r.id,
          title: r.title,
          rationale: r.rationale,
          status: r.status
        })),
        keyFacts: facts.map((r) => ({
          id: r.id,
          key: r.key,
          valueJson: r.valueJson as Record<string, unknown>,
          confidence: r.confidence?.toNumber() ?? null,
          storedBy: r.storedBy
        })),
        recentActivity: (events.length > 0
          ? events
          : [
              ...decisions.slice(0, 5).map((r) => ({
                id: `synthetic_decision_${r.id}`,
                eventType: "decision.updated",
                actorId,
                createdAt: new Date().toISOString()
              })),
              ...facts.slice(0, 5).map((r) => ({
                id: `synthetic_fact_${r.id}`,
                eventType: "fact.updated",
                actorId,
                createdAt: new Date().toISOString()
              }))
            ]).map((r) => ({
          id: r.id,
          eventType: r.eventType,
          actorId: r.actorId,
          createdAt: r.createdAt
        })),
        conventions,
        gaps
      });
    }
  };
}
