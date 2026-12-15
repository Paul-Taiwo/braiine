import { continuityNow } from "@one-brain/continuity-writes";
import type { Claims } from "@one-brain/contracts";
import {
  ContextPacketInputSchema,
  ContextPacketOutputSchema,
  SearchInputSchema,
  SearchOutputSchema,
  TimelineInputSchema,
  TimelineOutputSchema,
  FeedbackInputSchema,
  StateDiffInputSchema,
  StateDiffOutputSchema,
  EvidenceTraceInputSchema,
  EvidenceTraceOutputSchema,
  GetConventionsInputSchema,
  GetConventionsOutputSchema,
  ArtifactListInputSchema,
  ArtifactListOutputSchema,
  ArtifactReadInputSchema,
  ArtifactReadOutputSchema,
  SkillsAvailableInputSchema,
  SkillsAvailableOutputSchema,
  SkillReadInputSchema,
  SkillReadOutputSchema,
  SkillFileInputSchema,
  SkillFileOutputSchema
} from "@one-brain/contracts";
import { compileContextPacket } from "@one-brain/context-compiler";
import { hybridSearch, fetchTimeline } from "@one-brain/memory-core";
import { eventResourceAclWhere, eventResourceVisibilityWhere } from "@one-brain/db";
import { canReadArtifact, isHiddenArtifact, listArtifacts, listConventions, loadSkill, prisma, readArtifact, readSkillFile,
  recordFeedback } from "@one-brain/ingest-service";
import { McpToolError, type ToolRegistry } from "./types.js";
import { parseVersionEventId, coerceScope } from "./helpers.js";
import { buildStateHandlers } from "./handlers-state.js";
import { buildProfileHandlers } from "./handlers-profile.js";
import { deniedResources, loadAclRules, loadHiddenResources } from "./safety.js";

import { accessibleTenantIds, additionalReadTenantIds } from "./access.js";
import { isSkillVisibleTo, loadHiddenByTenant, visibleSkillFoldersWhere } from "./skill-access.js";

const EVIDENCE_PAGE_SIZE = 50;

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" });
}

export function buildReadHandlers(claims: Claims): Partial<ToolRegistry> {
  return {
    "brain_context_packet": async (input) => {
      const safeInput = ContextPacketInputSchema.parse(input);
      const additionalTenantIds = await additionalReadTenantIds(claims, safeInput.tenantId);
      const output = await compileContextPacket({ ...safeInput, additionalTenantIds });
      return ContextPacketOutputSchema.parse(output);
    },
    "brain_search": async (input) => {
      const safeInput = SearchInputSchema.parse(input);
      const additionalTenantIds = await additionalReadTenantIds(claims, safeInput.tenantId);
      const acl = await loadAclRules(safeInput.tenantId, claims);
      const output = await hybridSearch({ ...safeInput, additionalTenantIds }, {
        event: deniedResources(acl, "event"),
        fact: deniedResources(acl, "fact"), decision: deniedResources(acl, "decision"),
        task: deniedResources(acl, "task"), convention: deniedResources(acl, "convention"),
        artifact: deniedResources(acl, "artifact"), folder: deniedResources(acl, "folder")
      });
      return SearchOutputSchema.parse(output);
    },
    "brain_get_timeline": async (input) => {
      const safeInput = TimelineInputSchema.parse(input);
      const acl = await loadAclRules(safeInput.tenantId, claims);
      const output = await fetchTimeline(safeInput, {
        event: deniedResources(acl, "event"),
        fact: deniedResources(acl, "fact"), decision: deniedResources(acl, "decision"),
        task: deniedResources(acl, "task"), convention: deniedResources(acl, "convention"),
        artifact: deniedResources(acl, "artifact"), folder: deniedResources(acl, "folder")
      });
      return TimelineOutputSchema.parse(output);
    },
    "brain_feedback": async (input) => {
      const safeInput = FeedbackInputSchema.parse(input);
      await recordFeedback(safeInput);
      return { ok: true, packetId: safeInput.packetId, rating: safeInput.rating };
    },
    "brain_state_diff": async (input) => {
      const safeInput = StateDiffInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, scope, fromVersion, toVersion } = safeInput;
      const acl = await loadAclRules(tenantId, claims);
      const eventDeny = deniedResources(acl, "event");
      const visibilityWhere = await eventResourceVisibilityWhere(tenantId, safeInput.actorId, scope.projectId);
      const eventWhere = {
        tenantId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        ...(scope.projectId ? { OR: [
          { projectId: scope.projectId },
          { projectId: null, actorId: safeInput.actorId }
        ] } : {}),
        ...(eventDeny.all
          ? { id: { in: [] as string[] } }
          : eventDeny.ids.length ? { id: { notIn: eventDeny.ids } } : {}),
        AND: [
          eventResourceAclWhere({
            fact: deniedResources(acl, "fact"), decision: deniedResources(acl, "decision"),
            task: deniedResources(acl, "task"), convention: deniedResources(acl, "convention"),
            artifact: deniedResources(acl, "artifact"), folder: deniedResources(acl, "folder")
          }),
          visibilityWhere
        ]
      };

      const versionPrefix = `${scope.scopeType}:${scope.scopeId}:v`;
      const numericVersion = (token: string): bigint | null => {
        if (!token.startsWith(versionPrefix)) return null;
        const suffix = token.slice(versionPrefix.length);
        return /^(0|[1-9][0-9]*)$/.test(suffix) ? BigInt(suffix) : null;
      };
      const fromNumber = numericVersion(fromVersion);
      const toNumber = numericVersion(toVersion);
      if (fromNumber !== null || toNumber !== null) {
        if (fromNumber === null || toNumber === null || fromNumber > toNumber) {
          throw new McpToolError("VERSION_CONFLICT", "State-diff boundaries are unavailable or reversed in this scope");
        }
        const revisionWhere = {
          tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId,
          stateKey: "last_event"
        };
        const endpointVersions = [fromNumber, toNumber].filter((version) => version > 0n);
        const endpoints = await prisma.workingStateRevision.findMany({
          where: { ...revisionWhere, version: { in: endpointVersions } },
          select: { version: true }
        });
        if (new Set(endpoints.map((row) => row.version.toString())).size !==
            new Set(endpointVersions.map((version) => version.toString())).size) {
          throw new McpToolError("VERSION_CONFLICT", "State-diff boundary is unavailable in this scope");
        }
        const windowWhere = {
          ...revisionWhere,
          version: { gt: fromNumber, lte: toNumber }
        };
        const [revisionCount, baselineCount] = await Promise.all([
          prisma.workingStateRevision.count({ where: windowWhere }),
          prisma.workingStateRevision.count({ where: { ...windowWhere, captureKind: "baseline" } })
        ]);
        if (BigInt(revisionCount) !== toNumber - fromNumber || baselineCount > 0) {
          throw new McpToolError("VERSION_CONFLICT", "State-diff history is incomplete for this version window");
        }

        const visible: Array<{ id: string; eventType: string; resourceType: string | null; version: bigint }> = [];
        let cursor = fromNumber;
        let pageFull = false;
        while (cursor < toNumber && visible.length < 50 && !pageFull) {
          const revisions = await prisma.workingStateRevision.findMany({
            where: { ...revisionWhere, version: { gt: cursor, lte: toNumber } },
            orderBy: { version: "asc" },
            take: 100,
            select: { version: true, sourceEventId: true, operationKey: true }
          });
          if (revisions.length === 0 || revisions.some((row) => !row.sourceEventId)) {
            throw new McpToolError("VERSION_CONFLICT", "State-diff history is incomplete for this version window");
          }
          const ids = revisions.map((row) => row.sourceEventId!);
          const operationKeys = [...new Set(revisions.map((row) => row.operationKey).filter((key): key is string => !!key))];
          const allEvents = await prisma.eventLog.findMany({
            where: { tenantId, scopeType: scope.scopeType, scopeId: scope.scopeId,
              OR: [{ id: { in: ids } }, { operationKey: { in: operationKeys }, kind: "audit" }] },
            select: { id: true, eventType: true, resourceType: true,
              operationKey: true, kind: true, createdAt: true, payloadJson: true },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }]
          });
          const allById = new Map(allEvents.map((row) => [row.id, row]));
          if (ids.some((id) => !allById.has(id))) {
            throw new McpToolError("VERSION_CONFLICT", "State-diff history is incomplete for this version window");
          }
          const allowedEvents = await prisma.eventLog.findMany({
            where: { AND: [eventWhere,
              { id: { in: allEvents.map((row) => row.id) },
              eventType: { not: { startsWith: "tool_call." } } }] },
            select: { id: true, eventType: true, resourceType: true }
          });
          const allowedById = new Map(allowedEvents.filter((row) => {
            const payload = allById.get(row.id)?.payloadJson;
            const commandId = payload && typeof payload === "object" && !Array.isArray(payload)
              ? (payload as Record<string, unknown>).commandEventId : null;
            return typeof commandId !== "string" || !eventDeny.ids.includes(commandId);
          }).map((row) => [row.id, row]));
          for (const revision of revisions) {
            const anchor = allById.get(revision.sourceEventId!);
            if (revision.operationKey && (anchor?.operationKey !== revision.operationKey || anchor.kind !== "audit")) {
              throw new McpToolError("VERSION_CONFLICT", "State-diff anchor does not match its operation");
            }
            const candidates = revision.operationKey
              ? allEvents.filter((row) => row.operationKey === revision.operationKey && row.kind === "audit")
              : [anchor!];
            const entries = candidates.flatMap((row) => {
              const allowed = allowedById.get(row.id);
              return allowed ? [{ ...allowed, version: revision.version }] : [];
            });
            if (visible.length > 0 && visible.length + entries.length > 50) {
              pageFull = true;
              break;
            }
            visible.push(...entries);
            cursor = revision.version;
          }
        }
        return StateDiffOutputSchema.parse({
          tenantId, actorId: safeInput.actorId, scope, fromVersion, toVersion,
          changes: visible.map((row) => ({
            key: row.id, kind: "added" as const,
            note: `${row.resourceType ?? "event"}: ${row.eventType} projected at state version ${row.version}`
          })),
          hasMore: cursor < toNumber,
          nextFromVersion: cursor < toNumber ? `${versionPrefix}${cursor}` : null
        });
      }

      const fromEventId = parseVersionEventId(fromVersion);
      const toEventId = parseVersionEventId(toVersion);

      // A missing or out-of-scope boundary must not silently widen the diff.
      const isSentinel = (id: string) => id === "none" || id === "latest";
      const [fromRow, toRow] = await Promise.all([
        isSentinel(fromEventId)
          ? Promise.resolve(null)
          : prisma.eventLog.findFirst({ where: { AND: [eventWhere, { id: fromEventId }] }, select: { createdAt: true } }),
        isSentinel(toEventId)
          ? Promise.resolve(null)
          : prisma.eventLog.findFirst({ where: { AND: [eventWhere, { id: toEventId }] }, select: { createdAt: true } })
      ]);
      if ((!isSentinel(fromEventId) && fromRow === null) ||
          (!isSentinel(toEventId) && toRow === null)) {
        throw new McpToolError(
          "VERSION_CONFLICT",
          "State-diff boundary is unavailable in this scope. Use a resume version, visible event ID, or none/latest."
        );
      }

      const now = continuityNow();
      const fromTime = fromEventId === "none" ? new Date(0)
        : fromEventId === "latest" ? now : fromRow!.createdAt;
      const toTime = toEventId === "none" ? new Date(0)
        : toEventId === "latest" ? now : toRow!.createdAt;
      if (fromTime > toTime) {
        throw new McpToolError("VERSION_CONFLICT", "State-diff boundaries are reversed");
      }

      const events = await prisma.eventLog.findMany({
        where: {
          AND: [
            eventWhere,
            { eventType: { not: { startsWith: "tool_call." } } },
            fromRow
              ? { OR: [
                  { createdAt: { gt: fromTime } },
                  { createdAt: fromTime, id: { gt: fromEventId } }
                ] }
              : { createdAt: { gt: fromTime } },
            toRow
              ? { OR: [
                  { createdAt: { lt: toTime } },
                  { createdAt: toTime, id: { lte: toEventId } }
                ] }
              : { createdAt: { lte: toTime } }
          ]
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 51,
        select: { id: true, eventType: true, resourceType: true, createdAt: true }
      });

      const page = events.slice(0, 50);
      const hasMore = events.length > page.length;
      const changes = page.map((row) => ({
        key: row.id,
        kind: "added" as const,
        note: `${row.resourceType ?? "event"}: ${row.eventType} at ${row.createdAt.toISOString()}`
      }));

      return StateDiffOutputSchema.parse({
        tenantId,
        actorId: safeInput.actorId,
        scope,
        fromVersion,
        toVersion,
        changes,
        hasMore,
        nextFromVersion: hasMore ? page.at(-1)?.id ?? null : null
      });
    },
    "brain_evidence_trace": async (input) => {
      const safeInput = EvidenceTraceInputSchema.parse(coerceScope(input, claims.sub));
      const { tenantId, actorId, scope, traceId, cursor } = safeInput;
      const acl = await loadAclRules(tenantId, claims);
      const eventDeny = deniedResources(acl, "event");
      const visibilityWhere = await eventResourceVisibilityWhere(tenantId, actorId, scope.projectId);

      const trace = await prisma.packetTrace.findFirst({
        where: { tenantId, id: traceId, actorId },
        select: { id: true }
      });

      const linkWhere = {
        tenantId,
        targetRef: `trace://${traceId}`,
        eventLog: { is: {
          tenantId,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(eventDeny.all
            ? { id: { in: [] as string[] } }
            : eventDeny.ids.length ? { id: { notIn: eventDeny.ids } } : {}),
          AND: [eventResourceAclWhere({
            fact: deniedResources(acl, "fact"), decision: deniedResources(acl, "decision"),
            task: deniedResources(acl, "task"), convention: deniedResources(acl, "convention"),
            artifact: deniedResources(acl, "artifact"), folder: deniedResources(acl, "folder")
          }), visibilityWhere]
        } }
      };

      const cursorRow = cursor === undefined ? null : await prisma.eventLink.findFirst({
        where: { ...linkWhere, id: cursor },
        select: { createdAt: true }
      });
      if (cursor !== undefined && cursorRow === null) {
        throw new McpToolError("VERSION_CONFLICT", "Evidence cursor is unavailable for this trace in this scope");
      }

      const rows = await prisma.eventLink.findMany({
        where: cursorRow
          ? { AND: [linkWhere, { OR: [
              { createdAt: { lt: cursorRow.createdAt } },
              { createdAt: cursorRow.createdAt, id: { lt: cursor } }
            ] }] }
          : linkWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: EVIDENCE_PAGE_SIZE + 1,
        select: { id: true, linkType: true, eventId: true }
      });
      const links = rows.slice(0, EVIDENCE_PAGE_SIZE);
      const hasMore = rows.length > links.length;

      const normalizedLinks = links.map((row) => ({
        id: row.id,
        source: `event://${row.eventId}`,
        kind: row.linkType
      }));

      if (trace !== null && normalizedLinks.length === 0) {
        const hasOtherLinks = await prisma.eventLink.findFirst({
          where: { tenantId, targetRef: `trace://${traceId}` },
          select: { id: true }
        });
        if (hasOtherLinks === null) {
          normalizedLinks.push({
            id: traceId,
            source: `packet_trace://${traceId}`,
            kind: "packet_trace"
          });
        }
      }

      return EvidenceTraceOutputSchema.parse({
        tenantId,
        actorId,
        scope,
        traceId,
        links: normalizedLinks,
        hasMore,
        nextCursor: hasMore ? links.at(-1)?.id ?? null : null
      });
    },
    "brain_get_conventions": async (input) => {
      const safeInput = GetConventionsInputSchema.parse(coerceScope(input, claims.sub));
      const conventions = await listConventions({
        tenantId: safeInput.tenantId,
        scope: safeInput.scope,
        category: safeInput.category
      });

      return GetConventionsOutputSchema.parse({
        tenantId: safeInput.tenantId,
        actorId: safeInput.actorId,
        scope: safeInput.scope,
        conventions
      });
    },
    "brain_artifact_list": async (input) => {
      const safeInput = ArtifactListInputSchema.parse(coerceScope(input, claims.sub));
      const artifacts = await listArtifacts(safeInput.tenantId, safeInput.actorId, safeInput.scope, {
        type: safeInput.type,
        limit: safeInput.limit,
        hidden: await loadHiddenResources(safeInput.tenantId, claims)
      });

      return ArtifactListOutputSchema.parse({
        artifacts: artifacts.map((artifact) => ({
          id: artifact.id,
          name: artifact.name,
          artifactType: artifact.artifactType as "skill" | "doc" | "data" | "template" | "persona",
          description: artifact.description,
          visibility: artifact.visibility as "private" | "project" | "org",
          sizeBytes: Number(artifact.sizeBytes),
          createdAt: artifact.createdAt.toISOString()
        }))
      });
    },
    "brain_artifact_read": async (input) => {
      const safeInput = ArtifactReadInputSchema.parse(coerceScope(input, claims.sub));
      const hidden = await loadHiddenResources(safeInput.tenantId, claims);
      const target = await prisma.artifact.findFirst({ where: { id: safeInput.artifactId, tenantId: safeInput.tenantId },
        select: { id: true, folderId: true } });
      if (target && isHiddenArtifact(hidden, target)) throw notFound(`Artifact not found: ${safeInput.artifactId}`);
      const { record, content } = await readArtifact(
        safeInput.tenantId,
        safeInput.actorId,
        safeInput.scope,
        safeInput.artifactId
      );

      return ArtifactReadOutputSchema.parse({
        id: record.id,
        name: record.name,
        description: record.description,
        artifactType: record.artifactType as "skill" | "doc" | "data" | "template" | "persona",
        mimeType: record.mimeType,
        content,
        parsedMeta: record.parsedMeta as Record<string, unknown>
      });
    },
    "brain_skills_available": async (input) => {
      const safeInput = SkillsAvailableInputSchema.parse(coerceScope(input, claims.sub));
      const accessible = await accessibleTenantIds(claims);
      const tenantIds = [safeInput.tenantId];
      if (claims.personal_tenant_id && accessible.includes(claims.personal_tenant_id) && claims.personal_tenant_id !== safeInput.tenantId) {
        tenantIds.push(claims.personal_tenant_id);
      }

      const hiddenByTenant = await loadHiddenByTenant(tenantIds, claims);
      const visible = await prisma.knowledgeFolder.findMany({
        where: visibleSkillFoldersWhere(claims, hiddenByTenant),
        orderBy: { updatedAt: "desc" },
        take: 100,
        include: { artifacts: { where: { OR: [{ path: "SKILL.md" }, { name: "SKILL.md" }] } } }
      });

      return SkillsAvailableOutputSchema.parse({
        skills: visible.map((folder) => ({
          id: folder.id,
          name: folder.name,
          description: folder.description,
          scopeType: folder.scopeType,
          scopeId: folder.scopeId,
          hasSkillMd: folder.artifacts.some((artifact) => !isHiddenArtifact(hiddenByTenant.get(folder.tenantId)!, artifact)
            && canReadArtifact(artifact, safeInput.actorId, safeInput.scope))
        }))
      });
    },
    "brain_skill_read": async (input) => {
      const safeInput = SkillReadInputSchema.parse(coerceScope(input, claims.sub));
      const folder = await prisma.knowledgeFolder.findFirst({
        where: { id: safeInput.skillId, tenantId: safeInput.tenantId },
        select: { scopeType: true, scopeId: true, createdBy: true, tenantId: true }
      });
      const hidden = await loadHiddenResources(safeInput.tenantId, claims);
      if (!folder || !isSkillVisibleTo({ ...folder, id: safeInput.skillId }, claims, hidden)) {
        throw notFound(`Skill not found: ${safeInput.skillId}`);
      }
      const skill = await loadSkill(safeInput.tenantId, safeInput.skillId,
        { hidden, actorId: safeInput.actorId, scope: safeInput.scope });
      return SkillReadOutputSchema.parse({
        id: skill.folderId,
        name: skill.name,
        description: skill.description,
        frontmatter: skill.frontmatter,
        body: skill.body,
        manifest: skill.manifest
      });
    },
    "brain_skill_file": async (input) => {
      const safeInput = SkillFileInputSchema.parse(coerceScope(input, claims.sub));
      const hidden = await loadHiddenResources(safeInput.tenantId, claims);
      const folder = await prisma.knowledgeFolder.findFirst({
        where: { id: safeInput.skillId, tenantId: safeInput.tenantId },
        select: { scopeType: true, scopeId: true, createdBy: true, tenantId: true }
      });
      if (!folder || !isSkillVisibleTo({ ...folder, id: safeInput.skillId }, claims, hidden)) {
        throw notFound(`Skill not found: ${safeInput.skillId}`);
      }
      const file = await readSkillFile(
        safeInput.tenantId,
        safeInput.actorId,
        safeInput.scope,
        safeInput.skillId,
        safeInput.path,
        hidden
      );
      const text = typeof file.content === "string" ? file.content : Buffer.from(file.content).toString("utf-8");
      return SkillFileOutputSchema.parse({
        skillId: safeInput.skillId,
        path: file.path,
        mimeType: file.mimeType,
        content: text
      });
    },
    ...buildStateHandlers(claims),
    ...buildProfileHandlers(claims),
  };
}
