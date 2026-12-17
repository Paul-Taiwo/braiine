import { commitExtractedClaims, continuityNow, prepareExtractedClaims, withRetry,
  type ExtractedClaimInput } from "@one-brain/continuity-writes";
import { createHash, randomUUID } from "node:crypto";
import { upsertFactForPrincipal, writeDecisionForPrincipal, writeTaskForPrincipal } from "@one-brain/continuity-writes";
import { dismissPossibleDuplicate } from "@one-brain/continuity-writes";
import { z } from "zod";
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
  appendEventLog,
  enqueueConsolidation,
  extractFromText,
  prisma,
  toJson,
  type ExtractedItemSets
} from "@one-brain/ingest-service";
import { McpToolError, type ToolRegistry } from "./types.js";
import { coerceScope } from "./helpers.js";
import { buildGraphHandlers } from "./handlers-graph.js";
import { enforceWritePermission } from "./policy.js";
import { handleSetupCapture } from "./setup-capture/index.js";

export function buildWriteHandlers(
  claims: Claims,
  options: { extract?: (content: string, format: "markdown" | "plaintext" | "transcript") => Promise<ExtractedItemSets> } = {}
): Partial<ToolRegistry> {
  return {
    "brain_dismiss_possible_duplicate": async (input) => {
      const safeInput = z.object({ tenantId: z.string().min(1), pairId: z.string().min(1),
        operationId: z.string().min(1) }).parse(input);
      const result = await dismissPossibleDuplicate({ tenantId: safeInput.tenantId,
        pairId: safeInput.pairId, operationKey: safeInput.operationId,
        principal: claims.client_id ? { kind: "agent", userId: claims.sub, agentId: claims.client_id }
          : { kind: "user", userId: claims.sub } });
      return { ok: true, ...result };
    },
    "brain_upsert_fact": async (input) => {
      const safeInput = FactWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const result = await upsertFactForPrincipal(
        { ...safeInput, storedBy: claims.sub, agentId: claims.client_id ?? undefined,
          scope: safeInput.scope! },
        claims.client_id ? { kind: "agent", userId: claims.sub, agentId: claims.client_id }
          : { kind: "user", userId: claims.sub }
      );
      return { ok: true, ...result };
    },
    "brain_record_decision": async (input) => {
      const safeInput = DecisionWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const result = await writeDecisionForPrincipal({ ...safeInput, storedBy: claims.sub,
        scope: safeInput.scope! }, claims.client_id
          ? { kind: "agent", userId: claims.sub, agentId: claims.client_id }
          : { kind: "user", userId: claims.sub });
      return { ok: true, ...result };
    },
    "brain_record_task": async (input) => {
      const safeInput = TaskWriteSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const ownedTask = { ...safeInput, storedBy: claims.sub };
      const write = await writeTaskForPrincipal({ ...ownedTask, scope: safeInput.scope! },
        claims.client_id ? { kind: "agent", userId: claims.sub, agentId: claims.client_id }
          : { kind: "user", userId: claims.sub });
      if (write.alreadyApplied) return { ok: true, id: safeInput.id, alreadyApplied: true };
      const response: Record<string, unknown> = { ok: true, id: safeInput.id, revision: write.revision };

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
        } catch (error) {
          console.error("[mcp] task handoff check failed", error);
        }
      }

      return response;
    },
    "brain_capture_event": async (input) => {
      const safeInput = CaptureEventInputSchema.parse(coerceScope(input, claims.sub));
      if (safeInput.eventType.startsWith("tool_call.")) {
        throw new McpToolError("POLICY_DENIED", "This event type is reserved for server telemetry");
      }
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      const provenance = safeInput.provenance ?? {};
      const normalizedProvenance: Record<string, unknown> = {
        ...(provenance as Record<string, unknown>),
        source: "tool://brain_capture_event",
        storedBy: claims.sub,
        capturedAt: continuityNow().toISOString()
      };
      const provenanceIdempotencyKey = normalizedProvenance.idempotencyKey;
      const idempotencyFromProvenance =
        typeof provenanceIdempotencyKey === "string" && provenanceIdempotencyKey.length > 0
          ? provenanceIdempotencyKey
          : null;

      const evidenceLinks = Array.isArray((provenance as Record<string, unknown>).evidenceLinks)
        ? ((provenance as Record<string, unknown>).evidenceLinks as Array<Record<string, unknown>>)
          .filter((link) => typeof link.targetRef === "string" && typeof link.linkType === "string")
          .map((link) => ({
            linkType: link.linkType as string,
            targetRef: link.targetRef as string,
            linkedEventId: typeof link.linkedEventId === "string" ? link.linkedEventId : undefined,
            metadataJson: typeof link.metadata === "object" && link.metadata !== null
              ? link.metadata as Record<string, unknown> : {}
          }))
        : [];

      const persisted = await appendEventLog({
        id: `evt_${randomUUID()}`,
        tenantId: safeInput.tenantId,
        actorId: claims.sub,
        agentId: claims.client_id ?? null,
        eventType: safeInput.eventType,
        sourceType: "mcp",
        sourceRef: "tool://brain_capture_event",
        scope: safeInput.scope,
        payloadJson: safeInput.payload,
        provenanceJson: normalizedProvenance,
        evidenceLinks,
        idempotencyKey:
          idempotencyFromProvenance ??
          `capture_${claims.sub}_${safeInput.scope.scopeType}_${safeInput.scope.scopeId}_${safeInput.eventType}_${continuityNow().getTime()}`
      });

      if (persisted.inserted) {
        await enqueueConsolidation({ tenantId: safeInput.tenantId, eventId: persisted.id });
      }

      return CaptureEventOutputSchema.parse({
        tenantId: safeInput.tenantId,
        actorId: claims.sub,
        scope: safeInput.scope,
        eventId: persisted.id,
        accepted: true
      });
    },
    "brain_ingest_text": async (input) => {
      const safeInput = IngestTextInputSchema.parse(coerceScope(input, claims.sub));
      enforceWritePermission(safeInput.tenantId, claims, safeInput.scope);
      if (safeInput.actorId !== claims.sub) {
        throw new McpToolError("UNAUTHORIZED_SCOPE", "Ingest actor must match the authenticated principal");
      }
      const extracted = await (options.extract ?? extractFromText)(safeInput.content, safeInput.format);

      const factIds: string[] = [];
      const decisionIds: string[] = [];
      const taskIds: string[] = [];
      const extractedClaims: ExtractedClaimInput[] = [];
      const sourceRef = safeInput.sourceRef ?? "ingest://text";
      const principal = claims.client_id ? { kind: "agent" as const, userId: claims.sub, agentId: claims.client_id }
        : { kind: "user" as const, userId: claims.sub };

      for (const item of extracted.facts) {
        const id = `ing_fact_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.key}`)
          .digest("hex")
          .slice(0, 16)}`;
        factIds.push(id);
        extractedClaims.push({ kind: "fact", value: {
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
          sourceRef,
          storedBy: safeInput.actorId,
          agentId: claims.client_id ?? undefined,
          scope: safeInput.scope
        } });
      }

      for (const item of extracted.decisions) {
        const id = `ing_dec_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.title}`)
          .digest("hex")
          .slice(0, 16)}`;
        decisionIds.push(id);
        extractedClaims.push({ kind: "decision", value: {
          id,
          tenantId: safeInput.tenantId,
          title: item.title,
          rationale: item.rationale,
          status: "open",
          sourceRef,
          storedBy: safeInput.actorId,
          scope: safeInput.scope
        } });
      }

      for (const item of extracted.tasks) {
        const id = `ing_task_${createHash("sha256")
          .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.title}`)
          .digest("hex")
          .slice(0, 16)}`;
        taskIds.push(id);
        extractedClaims.push({ kind: "task", value: {
          id,
          tenantId: safeInput.tenantId,
          title: item.title,
          status: item.status,
          sourceRef,
          storedBy: safeInput.actorId,
          scope: safeInput.scope
        } });
      }

      for (const item of extracted.conventions) {
        extractedClaims.push({ kind: "convention", value: {
          id: `conv_${createHash("sha256")
            .update(`${safeInput.tenantId}:${safeInput.scope.scopeType}:${safeInput.scope.scopeId}:${item.key}`)
            .digest("hex")
            .slice(0, 16)}`,
          tenantId: safeInput.tenantId,
          scope: safeInput.scope,
          key: item.key,
          value: item.value,
          source: sourceRef,
          category: "ingested"
        } });
      }

      const preparedClaims = await prepareExtractedClaims(extractedClaims, principal,
        { tenantId: safeInput.tenantId, scope: safeInput.scope }, randomUUID());
      const entityNameToId = new Map<string, string>();
      const committedClaims = await withRetry(() => prisma.$transaction(async (tx) => {
        const results = await commitExtractedClaims(preparedClaims, tx);
        for (const item of (extracted.entities ?? [])) {
        const entityId = `ent_${createHash("sha256")
          .update(`${safeInput.tenantId}:${item.type}:${item.name}`)
          .digest("hex")
          .slice(0, 16)}`;
        entityNameToId.set(item.name, entityId);
        await tx.entity.upsert({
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
        for (const edge of (extracted.edges ?? [])) {
        const fromId = entityNameToId.get(edge.from);
        const toId = entityNameToId.get(edge.to);
        if (!fromId || !toId) continue;
        const edgeId = `edge_${createHash("sha256")
          .update(`${safeInput.tenantId}:${fromId}:${toId}:${edge.kind}`)
          .digest("hex")
          .slice(0, 16)}`;
        await tx.entityEdge.upsert({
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
        return results;
      }, { timeout: 60_000 }), "The ingest could not commit");
      decisionIds.splice(0, decisionIds.length,
        ...committedClaims.filter((claim) => claim.kind === "decision").map((claim) => claim.id));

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
