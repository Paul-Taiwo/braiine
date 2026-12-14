import { createHash, randomUUID } from "node:crypto";
import {
  FactWriteSchema,
  DecisionWriteSchema,
  TaskWriteSchema,
  CaptureEventInputSchema,
  CaptureEventOutputSchema,
  IngestTextInputSchema,
  IngestTextOutputSchema,
  type Claims
} from "@one-brain/contracts";
import {
  appendEventLink,
  appendEventLog,
  enqueueConsolidation,
  extractFromText,
  prisma,
  toJson,
  upsertDecision,
  upsertFact,
  upsertTask
} from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { coerceScope } from "./helpers.js";
import { buildGraphHandlers } from "./handlers-graph.js";
import { enforceWritePermission } from "./policy.js";
import { handleSetupCapture } from "./setup-capture/index.js";

export function buildWriteHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_upsert_fact": async (input) => {
      const safeInput = FactWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      await upsertFact({ ...safeInput, storedBy: safeInput.storedBy ?? claims.sub, agentId: claims.client_id ?? undefined });
      return { ok: true, id: safeInput.id };
    },
    "brain_record_decision": async (input) => {
      const safeInput = DecisionWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      await upsertDecision({ ...safeInput, storedBy: safeInput.storedBy ?? claims.sub });
      return { ok: true, id: safeInput.id };
    },
    "brain_record_task": async (input) => {
      const safeInput = TaskWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      await upsertTask({ ...safeInput, storedBy: safeInput.storedBy ?? claims.sub });
      const response: Record<string, unknown> = { ok: true, id: safeInput.id };

      if (safeInput.status === "done") {
        try {
          const taskScope = safeInput.scope;
          const handoffCheck = await prisma.fact.findFirst({
            where: {
              tenantId: safeInput.tenantId,
              ...(taskScope
                ? {
                    OR: [
                      {
                        key: { contains: "handoff", mode: "insensitive" },
                        sourceRef: { contains: `${taskScope.scopeType}:${taskScope.scopeId}`, mode: "insensitive" }
                      },
                      {
                        key: { startsWith: `${safeInput.id}.`, mode: "insensitive" }
                      }
                    ]
                  }
                : {
                    OR: [
                      { key: { contains: "handoff", mode: "insensitive" } },
                      { key: { startsWith: `${safeInput.id}.`, mode: "insensitive" } }
                    ]
                  })
            },
            select: { id: true }
          });
          if (!handoffCheck) {
            response.nextActionRequired = "write_handoff";
            response.handoffTemplate = {
              key: `${safeInput.id}.handoff_summary`,
              value: {
                what_shipped: safeInput.title,
                key_decisions: [],
                known_gaps: [],
                next_steps: []
              }
            };
            response._hints = [{
              type: "handoff_reminder",
              message: "Task marked done with no scoped handoff. Write handoff now so next agent can continue without re-discovery.",
              suggestedTool: "brain_upsert_fact",
              suggestedKeys: [
                `${safeInput.id}.handoff_summary`,
                `${safeInput.id}.key_decisions`,
                `${safeInput.id}.next_steps`,
                `${safeInput.id}.known_gaps`
              ]
            }];
          }
        } catch {
          // best-effort — never block the response
        }
      }

      return response;
    },
    "brain_capture_event": async (input) => {
      const safeInput = CaptureEventInputSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const provenance = safeInput.provenance ?? {};
      const normalizedProvenance: Record<string, unknown> = {
        source: "tool://brain_capture_event",
        storedBy: safeInput.actorId,
        capturedAt: new Date().toISOString(),
        ...(provenance as Record<string, unknown>)
      };
      const provenanceIdempotencyKey = normalizedProvenance.idempotencyKey;
      const idempotencyFromProvenance =
        typeof provenanceIdempotencyKey === "string" && provenanceIdempotencyKey.length > 0
          ? provenanceIdempotencyKey
          : null;

      const persisted = await appendEventLog({
        id: `evt_${randomUUID()}`,
        tenantId: safeInput.tenantId,
        actorId: safeInput.actorId,
        agentId: claims.client_id ?? null,
        eventType: safeInput.eventType,
        sourceType: "mcp",
        sourceRef: "tool://brain_capture_event",
        scope: safeInput.scope,
        payloadJson: safeInput.payload,
        provenanceJson: normalizedProvenance,
        idempotencyKey:
          idempotencyFromProvenance ??
          `capture_${safeInput.actorId}_${safeInput.scope.scopeType}_${safeInput.scope.scopeId}_${safeInput.eventType}_${Date.now()}`
      });

      const evidenceLinks = Array.isArray((provenance as Record<string, unknown>).evidenceLinks)
        ? ((provenance as Record<string, unknown>).evidenceLinks as Array<Record<string, unknown>>)
        : [];

      for (const link of evidenceLinks) {
        if (typeof link.targetRef !== "string" || typeof link.linkType !== "string") {
          continue;
        }

        await appendEventLink({
          tenantId: safeInput.tenantId,
          eventId: persisted.id,
          linkType: link.linkType,
          targetRef: link.targetRef,
          linkedEventId: typeof link.linkedEventId === "string" ? link.linkedEventId : undefined,
          metadataJson: typeof link.metadata === "object" && link.metadata !== null ? (link.metadata as Record<string, unknown>) : {}
        });
      }

      if (persisted.inserted) {
        await enqueueConsolidation({ tenantId: safeInput.tenantId, eventId: persisted.id });
      }

      return CaptureEventOutputSchema.parse({
        tenantId: safeInput.tenantId,
        actorId: safeInput.actorId,
        scope: safeInput.scope,
        eventId: persisted.id,
        accepted: true
      });
    },
    "brain_ingest_text": async (input) => {
      const safeInput = IngestTextInputSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const extracted = await extractFromText(safeInput.content, safeInput.format);

      const factIds: string[] = [];
      const decisionIds: string[] = [];
      const taskIds: string[] = [];

      for (const item of extracted.facts) {
        const id = `ing_fact_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.key}`)
          .digest("hex")
          .slice(0, 16)}`;
        factIds.push(id);
        await upsertFact({
          id,
          tenantId: safeInput.tenantId,
          key: item.key,
          valueJson: { value: item.value },
          confidence: item.confidence,
          category: item.category,
          memoryTier: item.memoryTier,
          validFrom: item.validFrom,
          validUntil: item.validUntil,
          ...(item.supersedes ? { linkKind: "supersedes" as const } : {}),
          sourceRef: safeInput.sourceRef ?? "ingest://text",
          storedBy: safeInput.actorId,
          agentId: claims.client_id ?? undefined,
          scope: safeInput.scope
        });
      }

      for (const item of extracted.decisions) {
        const id = `ing_dec_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.title}`)
          .digest("hex")
          .slice(0, 16)}`;
        decisionIds.push(id);
        await upsertDecision({
          id,
          tenantId: safeInput.tenantId,
          title: item.title,
          rationale: item.rationale,
          status: "open",
          sourceRef: safeInput.sourceRef ?? "ingest://text",
          storedBy: safeInput.actorId,
          scope: safeInput.scope
        });
      }

      for (const item of extracted.tasks) {
        const id = `ing_task_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.title}`)
          .digest("hex")
          .slice(0, 16)}`;
        taskIds.push(id);
        await upsertTask({
          id,
          tenantId: safeInput.tenantId,
          title: item.title,
          status: item.status,
          sourceRef: safeInput.sourceRef ?? "ingest://text",
          storedBy: safeInput.actorId,
          scope: safeInput.scope
        });
      }

      for (const item of extracted.conventions) {
        await prisma.convention.upsert({
          where: {
            tenantId_scopeType_scopeId_key: {
              tenantId: safeInput.tenantId,
              scopeType: safeInput.scope.scopeType,
              scopeId: safeInput.scope.scopeId,
              key: item.key
            }
          },
          create: {
            id: `conv_${createHash("sha256")
              .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.key}`)
              .digest("hex")
              .slice(0, 16)}`,
            tenantId: safeInput.tenantId,
            scopeType: safeInput.scope.scopeType,
            scopeId: safeInput.scope.scopeId,
            category: "ingested",
            key: item.key,
            value: item.value,
            source: safeInput.sourceRef ?? "ingest://text"
          },
          update: {
            value: item.value,
            source: safeInput.sourceRef ?? "ingest://text"
          }
        });
      }

      // Auto-create entities extracted from text
      const entityNameToId = new Map<string, string>();
      for (const item of (extracted.entities ?? [])) {
        const entityId = `ent_${createHash("sha256")
          .update(`${safeInput.tenantId}:${item.type}:${item.name}`)
          .digest("hex")
          .slice(0, 16)}`;
        entityNameToId.set(item.name, entityId);
        await prisma.entity.upsert({
          where: { tenantId_id: { tenantId: safeInput.tenantId, id: entityId } },
          create: {
            id: entityId,
            tenantId: safeInput.tenantId,
            entityType: item.type,
            name: item.name,
            attrsJson: toJson(item.attrs)
          },
          update: { attrsJson: toJson(item.attrs) }
        });
      }

      // Auto-create edges between extracted entities
      for (const edge of (extracted.edges ?? [])) {
        const fromId = entityNameToId.get(edge.from);
        const toId = entityNameToId.get(edge.to);
        if (!fromId || !toId) continue;
        const edgeId = `edge_${createHash("sha256")
          .update(`${safeInput.tenantId}:${fromId}:${toId}:${edge.kind}`)
          .digest("hex")
          .slice(0, 16)}`;
        await prisma.entityEdge.upsert({
          where: { id: edgeId },
          create: {
            id: edgeId,
            tenantId: safeInput.tenantId,
            fromId,
            fromType: "entity",
            toId,
            toType: "entity",
            edgeKind: edge.kind,
            weight: 1.0,
            metaJson: {}
          },
          update: { weight: 1.0 }
        });
      }

      return IngestTextOutputSchema.parse({
        tenantId: safeInput.tenantId,
        actorId: safeInput.actorId,
        scope: safeInput.scope,
        extracted: {
          facts: factIds.length,
          decisions: decisionIds.length,
          tasks: taskIds.length,
          conventions: extracted.conventions.length
        },
        ids: {
          facts: factIds,
          decisions: decisionIds,
          tasks: taskIds
        },
        itemsExtracted: factIds.length + decisionIds.length + taskIds.length + entityNameToId.size
      });
    },

    "brain_setup_capture": async (input) => {
      enforceWritePermission(claims.tenant_id, claims, { scopeType: "individual", scopeId: claims.sub });
      const mcpUrl = process.env.ONE_BRAIN_MCP_URL ?? "http://localhost:3030/mcp";
      return handleSetupCapture(input, claims, { mcpUrl });
    },

    ...buildGraphHandlers(claims),
  };
}
