import { continuityNow } from "@one-brain/continuity-writes";
import type { Claims } from "@one-brain/contracts";
import {
  ResumeStateInputSchema,
  ResumeStateOutputSchema,
  HandoffStateInputSchema,
  HandoffStateOutputSchema
} from "@one-brain/contracts";
import { listConventions, prisma } from "@one-brain/ingest-service";
import { eventResourceAclSql, eventResourceVisibilitySql } from "@one-brain/db";
import { McpToolError, type ToolRegistry } from "./types.js";
import { profileRetentionDays, profileLimits, coerceScope } from "./helpers.js";
import { isMemberOfTenant } from "./access.js";
import { readPossibleDuplicates } from "./possible-duplicates.js";
import { deniedResources, enforceToolAcl, loadAclRules, postFilterByAcl } from "./safety.js";

function deniedIdWhere(denied: { all: boolean; ids: string[] }) {
  return denied.all ? { id: { in: [] as string[] } } :
    denied.ids.length ? { id: { notIn: denied.ids } } : {};
}

export function buildStateHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_resume_state": async (input) => {
      const safeInput = ResumeStateInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, scope, actorId, profile } = safeInput;
      const limits = profileLimits(profile);
      const retentionDays = profileRetentionDays(profile);
      const acl = await loadAclRules(tenantId, claims);
      const taskDeny = deniedResources(acl, "task");
      const eventDeny = deniedResources(acl, "event");
      const decisionDeny = deniedResources(acl, "decision");
      const factDeny = deniedResources(acl, "fact");
      const conventionDeny = deniedResources(acl, "convention");
      const resourceEventFilter = eventResourceAclSql({
        fact: factDeny, decision: decisionDeny, task: taskDeny, convention: conventionDeny,
        artifact: deniedResources(acl, "artifact"), folder: deniedResources(acl, "folder")
      });
      const resourceVisibilityFilter = eventResourceVisibilitySql(actorId, scope.projectId);

      const stateRow = await prisma.workingState.findFirst({
        where: { tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId, stateKey: "last_event" },
        select: { version: true }
      });

      const scopedRecordLimit = Math.max(limits.facts, limits.decisions) * 4;

      const [commitments, events, conventions, scopedDecisions, scopedFacts] = await Promise.all([
        prisma.task.findMany({
          where: {
            tenantId,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            ...(scope.projectId
              ? { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }
              : {}),
            status: { notIn: ["done", "archived"] },
            ...deniedIdWhere(taskDeny)
          },
          orderBy: { updatedAt: "desc" },
          take: limits.commitments,
          select: { id: true, title: true, status: true, revision: true, assigneeId: true }
        }),
        prisma.$queryRaw<Array<{ id: string; eventType: string; createdAt: string }>>`
          SELECT id, event_type AS "eventType",
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "createdAt"
          FROM event_log
          WHERE tenant_id = ${tenantId}
            AND scope_type = ${scope.scopeType}
            AND scope_id = ${scope.scopeId}
            AND (${scope.projectId ?? null}::text IS NULL
              OR project_id = ${scope.projectId ?? null}
              OR (project_id IS NULL AND actor_id = ${actorId}))
            AND event_type NOT LIKE 'tool_call.%'
            AND NOT ${eventDeny.all}::boolean
            AND NOT (id = ANY(${eventDeny.ids}::text[]))
            ${resourceEventFilter}
            ${resourceVisibilityFilter}
            AND created_at >= ${new Date(continuityNow().getTime() - retentionDays * 24 * 60 * 60 * 1000)}
          ORDER BY created_at DESC LIMIT ${limits.events}
        `,
        listConventions({ tenantId, scope, excludeIds: conventionDeny.ids, denyAll: conventionDeny.all }),
        prisma.decision.findMany({
          where: {
            tenantId,
            ...deniedIdWhere(decisionDeny),
            AND: [
              ...(scope.projectId
                ? [{ OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }]
                : []),
              { OR: [
                { scopeType: scope.scopeType, scopeId: scope.scopeId },
                { scopeType: "individual", scopeId: actorId }
              ] }
            ]
          },
          orderBy: { createdAt: "desc" },
          take: scopedRecordLimit,
          select: { id: true }
        }),
        prisma.fact.findMany({
          where: {
            tenantId,
            ...deniedIdWhere(factDeny),
            AND: [
              { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
              { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
              ...(scope.projectId
                ? [{ OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }]
                : []),
              { OR: [
                { scopeType: scope.scopeType, scopeId: scope.scopeId },
                { scopeType: "individual", scopeId: actorId }
              ] }
            ]
          },
          orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
          take: scopedRecordLimit,
          select: { id: true }
        })
      ]);

      const decisionIds = [...new Set(scopedDecisions.map((r) => r.id))];
      const factIds = [...new Set(scopedFacts.map((r) => r.id))];
      const possibleDuplicates = await readPossibleDuplicates({ tenantId, actorId, scope,
        limit: limits.facts, deniedFactIds: factDeny.ids, denyAllFacts: factDeny.all });

      const syntheticEvents = events.length > 0
        ? events
        : [
            ...decisionIds.slice(0, 5).map((id) => ({
              id: `synthetic_decision_${id}`,
              eventType: "decision.updated",
              createdAt: continuityNow().toISOString()
            })),
            ...factIds.slice(0, 5).map((id) => ({
              id: `synthetic_fact_${id}`,
              eventType: "fact.updated",
              createdAt: continuityNow().toISOString()
            }))
          ];

      const gaps: string[] = [];
      if (commitments.length === 0 && syntheticEvents.length === 0 && decisionIds.length === 0 && factIds.length === 0)
        gaps.push("No prior activity found for this scope. This may be a new project.");
      if (conventions.length === 0)
        gaps.push("No conventions established. Consider defining working norms.");
      if ([taskDeny, eventDeny, decisionDeny, factDeny, conventionDeny]
        .some((denied) => denied.all || denied.ids.length > 0))
        gaps.push("Some records may have been omitted by access rules. Search with your own credentials before acting.");

      const version = stateRow?.version ?? 0n;

      return ResumeStateOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        stateVersion: `${scope.scopeType}:${scope.scopeId}:v${version}`,
        summary: `Profile ${profile}: scope ${scope.scopeType}:${scope.scopeId}. ${commitments.length} open commitments, ${events.length} recent events, ${decisionIds.length} decisions, ${factIds.length} facts.`,
        openCommitments: commitments.map((r) => ({
          id: r.id,
          citation: `task://${r.id}`,
          title: r.title,
          status: r.status,
          revision: r.revision,
          ownerId: r.assigneeId
        })),
        recentEvents: syntheticEvents.map((r) => ({
          id: r.id,
          eventType: r.eventType,
          createdAt: r.createdAt
        })),
        conventions,
        possibleDuplicates,
        gaps
      });
    },
    "brain_handoff_state": async (input) => {
      const safeInput = HandoffStateInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, scope, actorId, targetActorId, profile } = safeInput;
      const targetIsOtherActor = Boolean(targetActorId && targetActorId !== actorId);
      if (targetIsOtherActor && scope.scopeType === "individual") {
        throw new McpToolError("POLICY_DENIED", "An individual-scope handoff cannot target another actor. Promote shared records explicitly first.");
      }
      const targetClaims = targetIsOtherActor ? { ...claims, sub: targetActorId ?? claims.sub } : claims;
      if (targetIsOtherActor && !(await isMemberOfTenant(targetClaims, tenantId))) {
        throw new McpToolError("POLICY_DENIED", "The handoff target is not a member of this tenant.");
      }
      const [callerAcl, targetAcl] = await Promise.all([
        loadAclRules(tenantId, claims),
        targetIsOtherActor ? loadAclRules(tenantId, targetClaims) : Promise.resolve([])
      ]);
      if (targetIsOtherActor) {
        try {
          enforceToolAcl(targetAcl, "brain_handoff_state");
        } catch {
          throw new McpToolError("POLICY_DENIED", "The handoff target is denied access to this tool.");
        }
      }
      const visibleToBoth = <T extends { id: string }>(type: string, records: T[]): T[] =>
        postFilterByAcl(targetAcl, type, postFilterByAcl(callerAcl, type, records));
      const applicableAcl = [...callerAcl, ...targetAcl];
      const taskDeny = deniedResources(applicableAcl, "task");
      const eventDeny = deniedResources(applicableAcl, "event");
      const decisionDeny = deniedResources(applicableAcl, "decision");
      const factDeny = deniedResources(applicableAcl, "fact");
      const conventionDeny = deniedResources(applicableAcl, "convention");
      const resourceEventFilter = eventResourceAclSql({
        fact: factDeny, decision: decisionDeny, task: taskDeny, convention: conventionDeny,
        artifact: deniedResources(applicableAcl, "artifact"), folder: deniedResources(applicableAcl, "folder")
      });
      const resourceVisibilityFilter = eventResourceVisibilitySql(targetActorId ?? actorId, scope.projectId);
      const limits = profileLimits(profile);
      const retentionDays = profileRetentionDays(profile);
      const historicalDecisionStatuses = ["archived", "rejected", "superseded"];
      const decisionScopeWhere = {
        tenantId,
        AND: [
          ...(scope.projectId
            ? [targetIsOtherActor
              ? { projectId: scope.projectId }
              : { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }]
            : []),
          targetIsOtherActor
            ? { scopeType: scope.scopeType, scopeId: scope.scopeId }
            : { OR: [
                { scopeType: scope.scopeType, scopeId: scope.scopeId },
                { scopeType: "individual", scopeId: actorId }
              ] }
        ]
      };

      // Select each type from its authoritative table. A shared vector window
      // can be filled by one type (or many chunks of one item), hiding current
      // decisions or facts even though they fit their own profile limits.
      const [commitmentCandidates, eventCandidates, conventions, decisionSelection, factCandidates] = await Promise.all([
        prisma.task.findMany({
          where: {
            tenantId,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            ...(scope.projectId
              ? targetIsOtherActor
                ? { projectId: scope.projectId }
                : { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }
              : {}),
            status: { notIn: ["done", "archived"] },
            ...deniedIdWhere(taskDeny)
          },
          orderBy: { updatedAt: "desc" },
          take: limits.commitments + 1,
          select: { id: true, title: true, status: true, revision: true, assigneeId: true, dueAt: true }
        }),
        prisma.$queryRaw<Array<{ id: string; eventType: string; actorId: string | null; createdAt: string }>>`
          SELECT id, event_type AS "eventType", actor_id AS "actorId",
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "createdAt"
          FROM event_log
          WHERE tenant_id = ${tenantId}
            AND scope_type = ${scope.scopeType}
            AND scope_id = ${scope.scopeId}
            AND (${scope.projectId ?? null}::text IS NULL
              OR project_id = ${scope.projectId ?? null}
              OR (${!targetIsOtherActor}::boolean AND project_id IS NULL AND actor_id = ${actorId}))
            AND event_type NOT LIKE 'tool_call.%'
            AND NOT ${eventDeny.all}::boolean
            AND NOT (id = ANY(${eventDeny.ids}::text[]))
            ${resourceEventFilter}
            ${resourceVisibilityFilter}
            AND created_at >= ${new Date(continuityNow().getTime() - retentionDays * 24 * 60 * 60 * 1000)}
          ORDER BY created_at DESC LIMIT ${limits.events + 1}
        `,
        listConventions({ tenantId, scope, excludeIds: conventionDeny.ids, denyAll: conventionDeny.all }),
        (async () => {
          const select = { id: true, title: true, rationale: true, status: true, revision: true } as const;
          const current = await prisma.decision.findMany({
            where: { ...decisionScopeWhere, ...deniedIdWhere(decisionDeny), status: { notIn: historicalDecisionStatuses } },
            orderBy: { createdAt: "desc" },
            take: limits.decisions + 1,
            select
          });
          if (current.length > limits.decisions) {
            return { rows: current.slice(0, limits.decisions), omitted: true };
          }
          const historical = await prisma.decision.findMany({
            where: { ...decisionScopeWhere, ...deniedIdWhere(decisionDeny), status: { in: historicalDecisionStatuses } },
            orderBy: { createdAt: "desc" },
            take: limits.decisions - current.length + 1,
            select
          });
          const remaining = limits.decisions - current.length;
          return {
            rows: [...current, ...historical.slice(0, remaining)],
            omitted: historical.length > remaining
          };
        })(),
        prisma.fact.findMany({
          where: {
            tenantId,
            ...deniedIdWhere(factDeny),
            AND: [
              { OR: [{ confidence: null }, { confidence: { gte: 0.6 } }] },
              { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
              { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
              ...(scope.projectId
                ? [targetIsOtherActor
                  ? { projectId: scope.projectId }
                  : { OR: [{ projectId: scope.projectId }, { projectId: null, storedBy: actorId }] }]
                : []),
              targetIsOtherActor
                ? { scopeType: scope.scopeType, scopeId: scope.scopeId }
                : { OR: [
                    { scopeType: scope.scopeType, scopeId: scope.scopeId },
                    { scopeType: "individual", scopeId: actorId }
                  ] }
            ]
          },
          orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
          take: limits.facts + 1,
          select: { id: true, key: true, valueJson: true, confidence: true, storedBy: true, revision: true }
        })
      ]);

      const visibleCommitments = visibleToBoth("task", commitmentCandidates);
      const visibleEvents = visibleToBoth("event", eventCandidates);
      const visibleDecisions = visibleToBoth("decision", decisionSelection.rows);
      const visibleFacts = visibleToBoth("fact", factCandidates);
      const commitments = visibleCommitments.slice(0, limits.commitments);
      const events = visibleEvents.slice(0, limits.events);
      const decisions = visibleDecisions;
      const facts = visibleFacts.slice(0, limits.facts);
      const possibleDuplicates = await readPossibleDuplicates({ tenantId, actorId, scope,
        limit: limits.facts, deniedFactIds: factDeny.ids, denyAllFacts: factDeny.all,
        sharedOnly: targetIsOtherActor });
      const gaps: string[] = [];
      if (visibleCommitments.length !== commitmentCandidates.length ||
          visibleEvents.length !== eventCandidates.length ||
          visibleDecisions.length !== decisionSelection.rows.length ||
          visibleFacts.length !== factCandidates.length ||
          [taskDeny, eventDeny, decisionDeny, factDeny, conventionDeny]
            .some((denied) => denied.all || denied.ids.length > 0)) {
        gaps.push("Some records may have been omitted by access rules. The target should search with their own credentials before acting.");
      }
      if (commitmentCandidates.length > limits.commitments)
        gaps.push("Additional open commitments were omitted by the handoff limit. Search for more before acting.");
      if (eventCandidates.length > limits.events)
        gaps.push("Additional recent activity was omitted by the handoff limit. Check the timeline for more.");
      if (decisionSelection.omitted)
        gaps.push("Additional decisions were omitted by the handoff limit. Search for more before acting.");
      if (factCandidates.length > limits.facts)
        gaps.push("Additional current facts were omitted by the handoff limit. Search for more before acting.");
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
      const currentDecisions = decisions.filter((r) => !historicalDecisionStatuses.includes(r.status));
      const historicalDecisions = decisions.filter((r) => historicalDecisionStatuses.includes(r.status));
      const decisionsByTitle = new Map<string, { title: string; rationales: Set<string>; ids: string[] }>();
      for (const decision of currentDecisions) {
        const titleKey = decision.title.trim().replace(/\s+/g, " ").toLowerCase();
        const group = decisionsByTitle.get(titleKey) ?? {
          title: decision.title, rationales: new Set<string>(), ids: []
        };
        group.rationales.add((decision.rationale ?? "").trim());
        group.ids.push(decision.id);
        decisionsByTitle.set(titleKey, group);
      }
      const decisionConflicts = [...decisionsByTitle.values()]
        .filter((group) => group.ids.length > 1 && group.rationales.size > 1);
      for (const conflict of decisionConflicts) {
        gaps.push(`Potential decision conflict: ${conflict.title} has multiple current rationales. Verify before acting.`);
      }
      const evidenceRefs = [
        ...commitments.map((r) => `task://${r.id}`),
        ...decisions.map((r) => `decision://${r.id}`),
        ...facts.map((r) => `fact://${r.id}`)
      ];
      const brief = [
        "Open work:",
        ...(commitments.length ? commitments.map((r) =>
          `- [${r.status}] ${r.title} (task://${r.id})`) : ["- None recorded"]),
        ...(decisionConflicts.length ? [
          "Potential decision conflict (verify before acting):",
          ...decisionConflicts.map((group) =>
            `- ${group.title}: ${group.ids.map((id) => `decision://${id}`).join(", ")}`)
        ] : []),
        "Current decisions:",
        ...(currentDecisions.length ? currentDecisions.map((r) =>
          `- [${r.status}] ${r.title}${r.rationale ? ` — ${r.rationale}` : ""} (decision://${r.id})`) : ["- None recorded"]),
        "Possible duplicate facts:",
        ...(possibleDuplicates.length ? possibleDuplicates.map((pair) =>
          `- ${pair.factCitation} and ${pair.candidateCitation} (pair ${pair.id})`) : ["- None recorded"]),
        ...(historicalDecisions.length ? [
          "Historical decisions (do not treat as current):",
          ...historicalDecisions.map((r) =>
            `- [${r.status}] ${r.title}${r.rationale ? ` — ${r.rationale}` : ""} (decision://${r.id})`)
        ] : []),
        "Current facts and next steps:",
        ...(facts.length ? facts.map((r) =>
          `- ${r.key}: ${JSON.stringify(r.valueJson)} (fact://${r.id})`) : ["- None recorded"]),
        "Evidence references (copy the relevant exact references when reporting or acting):",
        ...(evidenceRefs.length ? evidenceRefs.map((ref) => `- ${ref}`) : ["- None"])
      ].join("\n");

      return HandoffStateOutputSchema.parse({
        tenantId,
        actorId,
        targetActorId: targetActorId ?? null,
        scope,
        handoffVersion: `v${continuityNow().getTime()}`,
        summary: summaryParts.join(". "),
        brief,
        evidenceRefs,
        continuationGuidance: [
          decisionConflicts.length
            ? "Current decisions disagree on a topic. Verify the conflict before acting; treat superseded records as history and cite the relevant evidence references."
            : "Use current records for the next action, treat superseded records as history, and copy the relevant evidence references into the response before acting.",
          ...(commitments.length > 0
            ? ["When reporting unfinished work, cite each relevant task:// reference alongside supporting fact:// or decision:// references. Planning a next action does not change a task's status."]
            : []),
          ...(targetIsOtherActor
            ? ["The target must pull the handoff with their own brain.read credential; this source-issued packet cannot verify the target's token scopes."]
            : [])
        ].join(" "),
        openCommitments: commitments.map((r) => ({
          id: r.id,
          citation: `task://${r.id}`,
          title: r.title,
          status: r.status,
          revision: r.revision,
          ownerId: r.assigneeId,
          dueAt: r.dueAt?.toISOString() ?? null
        })),
        recentDecisions: decisions.map((r) => ({
          id: r.id,
          revision: r.revision,
          citation: `decision://${r.id}`,
          title: r.title,
          rationale: r.rationale,
          status: r.status
        })),
        keyFacts: facts.map((r) => ({
          id: r.id,
          revision: r.revision,
          citation: `fact://${r.id}`,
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
                createdAt: continuityNow().toISOString()
              })),
              ...facts.slice(0, 5).map((r) => ({
                id: `synthetic_fact_${r.id}`,
                eventType: "fact.updated",
                actorId,
                createdAt: continuityNow().toISOString()
              }))
            ]).map((r) => ({
          id: r.id,
          eventType: r.eventType,
          actorId: r.actorId,
          createdAt: r.createdAt
        })),
        conventions,
        possibleDuplicates,
        gaps
      });
    }
  };
}
