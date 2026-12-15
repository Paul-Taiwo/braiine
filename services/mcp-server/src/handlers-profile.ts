import { continuityNow } from "@one-brain/continuity-writes";
import type { Claims } from "@one-brain/contracts";
import {
  ProfileInputSchema,
  ProfileOutputSchema,
  FactHistoryInputSchema,
  FactHistoryOutputSchema,
  DecisionHistoryInputSchema,
  DecisionHistoryOutputSchema
} from "@one-brain/contracts";
import { hybridRetrieve } from "@one-brain/memory-core";
import { listArtifacts, listConventions, prisma } from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { coerceScope } from "./helpers.js";
import { deniedResources, loadAclRules, loadHiddenResources } from "./safety.js";

export function buildProfileHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_profile": async (input) => {
      const safeInput = ProfileInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, query } = safeInput;
      const twoWeeksAgo = new Date(continuityNow().getTime() - 14 * 24 * 60 * 60 * 1000);
      const searchEnabled = typeof query === "string" && query.trim().length > 0 && typeof scope.projectId === "string";

      const [identityFacts, openTasks, recentDecisions, conventions, searchHits, availableSkills] = await Promise.all([
        prisma.fact.findMany({
          where: {
            tenantId,
            storedBy: actorId,
            AND: [
              { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
              { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] },
              { OR: [{ confidence: null }, { confidence: { gte: 0.7 } }] }
            ]
          },
          orderBy: [{ confidence: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
          take: 10,
          select: { key: true, valueJson: true }
        }),
        prisma.commitment.findMany({
          where: {
            tenantId,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            NOT: { status: "done" }
          },
          orderBy: { updatedAt: "desc" },
          take: 5,
          select: { id: true, title: true, status: true }
        }),
        prisma.decision.findMany({
          where: {
            tenantId,
            createdAt: { gte: twoWeeksAgo },
            ...(scope.projectId ? { projectId: scope.projectId } : {})
          },
          orderBy: { createdAt: "desc" },
          take: 3,
          select: { id: true, title: true }
        }),
        listConventions({ tenantId, scope }),
        searchEnabled
          ? hybridRetrieve({
              tenantId,
              actorId,
              query: query.trim(),
              scope: { projectId: scope.projectId, channels: [] },
              limit: 5
            })
          : Promise.resolve([]),
        listArtifacts(tenantId, actorId, scope, { type: "skill", limit: 20,
          hidden: await loadHiddenResources(tenantId, claims) })
      ]);

      const identityLines = identityFacts
        .map((item) => `- ${item.key}: ${JSON.stringify(item.valueJson)}`)
        .join("\n");
      const taskLines = openTasks.map((item) => `- [${item.status}] ${item.title}`).join("\n");
      const decisionLines = recentDecisions.map((item) => `- ${item.title}`).join("\n");
      const conventionLines = conventions.map((item) => `- ${item.key}: ${item.value}`).join("\n");
      const skillLines = availableSkills
        .map((item) => `- **${item.name}**: ${item.description ?? ""}`.trim())
        .join("\n");

      const formattedPrompt = [
        identityLines ? `## Actor Profile\n${identityLines}` : "",
        taskLines ? `## Open Tasks\n${taskLines}` : "",
        decisionLines ? `## Recent Decisions\n${decisionLines}` : "",
        conventionLines ? `## Working Conventions\n${conventionLines}` : "",
        skillLines ? `## Available Skills\n${skillLines}` : ""
      ]
        .filter((part) => part.length > 0)
        .join("\n\n");

      return ProfileOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        identity: identityFacts.map((item) => ({ key: item.key, value: item.valueJson as Record<string, unknown> })),
        activeState: {
          openTasks: openTasks.map((item) => ({ id: item.id, title: item.title, status: item.status })),
          recentDecisions: recentDecisions.map((item) => ({ id: item.id, title: item.title }))
        },
        conventions,
        formattedPrompt,
        availableSkills: availableSkills.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description
        })),
        searchHits: searchHits.map((hit) => ({
          id: hit.id,
          type: hit.type,
          text: hit.text,
          score: Number(hit.score.toFixed(4)),
          citation: hit.citation
        }))
      });
    },
    "brain_decision_history": async (input) => {
      const safeInput = DecisionHistoryInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, decisionId, limit, beforeRevision } = safeInput;
      const rows = await prisma.decisionRevision.findMany({
        where: {
          tenantId,
          decisionId,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(beforeRevision ? { revision: { lt: beforeRevision } } : {})
        },
        orderBy: { revision: "desc" },
        take: limit + 1
      });
      const page = rows.slice(0, limit);
      return DecisionHistoryOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        decisionId,
        history: page.map((row) => ({
          revision: row.revision,
          title: row.title,
          rationale: row.rationale,
          ownerId: row.ownerId,
          status: row.status,
          archivedFromStatus: row.archivedFromStatus,
          sourceRef: row.sourceRef,
          projectId: row.projectId,
          storedBy: row.storedBy,
          sessionRef: row.sessionRef,
          capturedAt: row.capturedAt.toISOString(),
          captureKind: row.captureKind
        })),
        nextBeforeRevision: rows.length > limit ? page.at(-1)?.revision ?? null : null
      });
    },
    "brain_fact_history": async (input) => {
      const safeInput = FactHistoryInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, factKey } = safeInput;
      const factDeny = deniedResources(await loadAclRules(tenantId, claims), "fact");
      if (factDeny.all) {
        return FactHistoryOutputSchema.parse({ tenantId, actorId, scope, factKey, history: [] });
      }
      const visibleScope = {
        tenantId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        ...(scope.projectId ? { projectId: scope.projectId } : {})
      };
      const select = {
        id: true, revision: true, key: true, valueJson: true, confidence: true,
        storedBy: true, sessionRef: true, sourceRef: true,
        supersedesFactId: true, linkedFactId: true, linkKind: true,
        category: true, memoryTier: true, validFrom: true,
        validUntil: true, createdAt: true, updatedAt: true
      } as const;
      const where = {
        ...visibleScope,
        key: factKey,
        ...(factDeny.ids.length ? { id: { notIn: factDeny.ids } } : {})
      };
      const active = await prisma.fact.findFirst({
        where: {
          ...where,
          AND: [
            { OR: [{ validFrom: null }, { validFrom: { lte: continuityNow() } }] },
            { OR: [{ validUntil: null }, { validUntil: { gt: continuityNow() } }] }
          ]
        },
        orderBy: { createdOrder: "desc" },
        select
      });
      const current = active ?? await prisma.fact.findFirst({
        where,
        orderBy: { createdOrder: "desc" },
        select
      });

      if (current === null) {
        return FactHistoryOutputSchema.parse({
          tenantId,
          actorId,
          scope,
          factKey,
          history: []
        });
      }

      const linkVisibility = new Map<string, boolean>();
      const visibleLinkId = async (id: string | null): Promise<string | null> => {
        if (!id || factDeny.ids.includes(id)) return null;
        let visible = linkVisibility.get(id);
        if (visible === undefined) {
          visible = Boolean(await prisma.fact.findFirst({
            where: { ...visibleScope, id }, select: { id: true }
          }));
          linkVisibility.set(id, visible);
        }
        return visible ? id : null;
      };
      type FactRow = NonNullable<typeof current>;
      const toHistoryItem = async (row: FactRow) => ({
        id: row.id,
        revision: row.revision,
        key: row.key,
        valueJson: row.valueJson as Record<string, unknown>,
        confidence: row.confidence?.toNumber() ?? null,
        storedBy: row.storedBy,
        sessionRef: row.sessionRef,
        sourceRef: row.sourceRef,
        supersedesFactId: await visibleLinkId(row.supersedesFactId),
        linkedFactId: await visibleLinkId(row.linkedFactId),
        linkKind: row.linkKind as "supersedes" | "extends" | "derives" | null,
        category: row.category,
        memoryTier: row.memoryTier as "session" | "user" | "org" | null,
        validFrom: row.validFrom?.toISOString() ?? null,
        validUntil: row.validUntil?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
      });
      const history = [await toHistoryItem(current)];

      // Resolve each link within the same tenant and visible scope. A bare fact
      // id is not globally unique and must never drive an unscoped traversal.
      const seen = new Set([current.id]);
      let nextId = current.supersedesFactId;
      for (let depth = 0; nextId && depth < 50; depth += 1) {
        if (seen.has(nextId)) break;
        if (factDeny.ids.includes(nextId)) break;
        const ancestor = await prisma.fact.findFirst({
          where: { ...visibleScope, id: nextId },
          select
        });
        if (!ancestor) break;
        seen.add(ancestor.id);
        history.push(await toHistoryItem(ancestor));
        nextId = ancestor.supersedesFactId;
      }

      return FactHistoryOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        factKey,
        history
      });
    }
  };
}
