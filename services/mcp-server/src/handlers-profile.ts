import type { Claims } from "@one-brain/contracts";
import {
  ProfileInputSchema,
  ProfileOutputSchema,
  FactHistoryInputSchema,
  FactHistoryOutputSchema
} from "@one-brain/contracts";
import { hybridRetrieve } from "@one-brain/memory-core";
import { listArtifacts, listConventions, prisma } from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { coerceScope } from "./helpers.js";

export function buildProfileHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_profile": async (input) => {
      const safeInput = ProfileInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, query } = safeInput;
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const searchEnabled = typeof query === "string" && query.trim().length > 0 && typeof scope.projectId === "string";

      const [identityFacts, openTasks, recentDecisions, conventions, searchHits, availableSkills] = await Promise.all([
        prisma.fact.findMany({
          where: {
            tenantId,
            storedBy: actorId,
            OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }],
            AND: [{ OR: [{ confidence: null }, { confidence: { gte: 0.7 } }] }]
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
        listArtifacts(tenantId, actorId, scope, { type: "skill", limit: 20 })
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
    "brain_fact_history": async (input) => {
      const safeInput = FactHistoryInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, factKey } = safeInput;
      const current = await prisma.fact.findFirst({
        where: {
          tenantId, key: factKey,
          // Scope isolation: individual facts only visible to their owner
          OR: [{ scopeType: { not: "individual" } }, { scopeId: actorId }]
        },
        orderBy: { updatedAt: "desc" },
        select: {
          id: true,
          key: true,
          valueJson: true,
          confidence: true,
          storedBy: true,
          sessionRef: true,
          sourceRef: true,
          supersedesFactId: true,
          linkedFactId: true,
          linkKind: true,
          category: true,
          memoryTier: true,
          validFrom: true,
          validUntil: true,
          createdAt: true,
          updatedAt: true
        }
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

      const history: Array<{
        id: string;
        key: string;
        valueJson: Record<string, unknown>;
        confidence: number | null;
        storedBy: string | null;
        sessionRef: string | null;
        sourceRef: string | null;
        supersedesFactId: string | null;
        linkedFactId: string | null;
        linkKind: "supersedes" | "extends" | "derives" | null;
        category: string | null;
        memoryTier: "session" | "user" | "org" | null;
        validFrom: string | null;
        validUntil: string | null;
        createdAt: string;
        updatedAt: string;
      }> = [
        {
          id: current.id,
          key: current.key,
          valueJson: current.valueJson as Record<string, unknown>,
          confidence: current.confidence?.toNumber() ?? null,
          storedBy: current.storedBy,
          sessionRef: current.sessionRef,
          sourceRef: current.sourceRef,
          supersedesFactId: current.supersedesFactId,
          linkedFactId: current.linkedFactId,
          linkKind: current.linkKind as "supersedes" | "extends" | "derives" | null,
          category: current.category,
          memoryTier: current.memoryTier as "session" | "user" | "org" | null,
          validFrom: current.validFrom?.toISOString() ?? null,
          validUntil: current.validUntil?.toISOString() ?? null,
          createdAt: current.createdAt.toISOString(),
          updatedAt: current.updatedAt.toISOString()
        }
      ];

      // Recursive CTE to fetch the entire supersedes chain in a single query
      const maxDepth = 50;
      const ancestors = await prisma.$queryRaw<Array<{
        id: string;
        key: string;
        value_json: Record<string, unknown>;
        confidence: number | null;
        stored_by: string | null;
        session_ref: string | null;
        source_ref: string | null;
        supersedes_fact_id: string | null;
        linked_fact_id: string | null;
        link_kind: string | null;
        category: string | null;
        memory_tier: string | null;
        valid_from: Date | null;
        valid_until: Date | null;
        created_at: Date;
        updated_at: Date;
      }>>`
        WITH RECURSIVE chain AS (
          SELECT id, key, value_json, confidence, stored_by, session_ref, source_ref,
                 supersedes_fact_id, linked_fact_id, link_kind, category, memory_tier,
                 valid_from, valid_until, created_at, updated_at, 1 AS depth
          FROM facts
          WHERE id = ${current.supersedesFactId}
          UNION ALL
          SELECT f.id, f.key, f.value_json, f.confidence, f.stored_by, f.session_ref, f.source_ref,
                 f.supersedes_fact_id, f.linked_fact_id, f.link_kind, f.category, f.memory_tier,
                 f.valid_from, f.valid_until, f.created_at, f.updated_at, c.depth + 1
          FROM facts f
          JOIN chain c ON f.id = c.supersedes_fact_id
          WHERE c.depth < ${maxDepth}
        )
        SELECT * FROM chain
      `;

      for (const ancestor of ancestors) {
        if (history.some((h) => h.id === ancestor.id)) break; // cycle guard
        history.push({
          id: ancestor.id,
          key: ancestor.key,
          valueJson: ancestor.value_json as Record<string, unknown>,
          confidence: ancestor.confidence !== null ? Number(ancestor.confidence) : null,
          storedBy: ancestor.stored_by,
          sessionRef: ancestor.session_ref,
          sourceRef: ancestor.source_ref,
          supersedesFactId: ancestor.supersedes_fact_id,
          linkedFactId: ancestor.linked_fact_id,
          linkKind: ancestor.link_kind as "supersedes" | "extends" | "derives" | null,
          category: ancestor.category,
          memoryTier: ancestor.memory_tier as "session" | "user" | "org" | null,
          validFrom: ancestor.valid_from?.toISOString() ?? null,
          validUntil: ancestor.valid_until?.toISOString() ?? null,
          createdAt: ancestor.created_at.toISOString(),
          updatedAt: ancestor.updated_at.toISOString()
        });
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
