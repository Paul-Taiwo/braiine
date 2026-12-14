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
import { listArtifacts, listConventions, loadSkill, prisma, readArtifact, readSkillFile, recordFeedback } from "@one-brain/ingest-service";
import type { ToolRegistry } from "./types.js";
import { parseVersionEventId, coerceScope } from "./helpers.js";
import { buildStateHandlers } from "./handlers-state.js";
import { buildProfileHandlers } from "./handlers-profile.js";

import { additionalReadTenantIds } from "./access.js";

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
      const output = await hybridSearch({ ...safeInput, additionalTenantIds });
      return SearchOutputSchema.parse(output);
    },
    "brain_get_timeline": async (input) => {
      const safeInput = TimelineInputSchema.parse(input);
      const output = await fetchTimeline(safeInput);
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

      const fromEventId = parseVersionEventId(fromVersion);
      const toEventId = parseVersionEventId(toVersion);

      // Resolve boundary timestamps: "none"/"latest"/missing = use epoch or now
      const isSentinel = (id: string) => !id || id === "none" || id === "latest";
      const [fromRow, toRow] = await Promise.all([
        isSentinel(fromEventId)
          ? Promise.resolve(null)
          : prisma.eventLog.findFirst({ where: { tenantId, id: fromEventId }, select: { createdAt: true } }),
        isSentinel(toEventId)
          ? Promise.resolve(null)
          : prisma.eventLog.findFirst({ where: { tenantId, id: toEventId }, select: { createdAt: true } })
      ]);

      const fromTime = fromRow?.createdAt ?? new Date(0);
      const toTime = toRow?.createdAt ?? new Date();

      const events = await prisma.eventLog.findMany({
        where: {
          tenantId,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          eventType: { not: { startsWith: "tool_call." } },
          createdAt: { gt: fromTime, lte: toTime }
        },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: { id: true, eventType: true, createdAt: true }
      });

      const changes = events.map((row) => ({
        key: row.id,
        kind: "added" as const,
        note: `${row.eventType} at ${row.createdAt.toISOString()}`
      }));

      return StateDiffOutputSchema.parse({
        tenantId,
        actorId: safeInput.actorId,
        scope,
        fromVersion,
        toVersion,
        changes
      });
    },
    "brain_evidence_trace": async (input) => {
      const safeInput = EvidenceTraceInputSchema.parse(coerceScope(input, claims.sub));

      const trace = await prisma.packetTrace.findFirst({
        where: { tenantId: safeInput.tenantId, id: safeInput.traceId },
        select: { id: true }
      });

      const links = await prisma.eventLink.findMany({
        where: { tenantId: safeInput.tenantId, targetRef: `trace://${safeInput.traceId}` },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, linkType: true, targetRef: true }
      });

      const normalizedLinks = links.map((row) => ({
        id: row.id,
        source: row.targetRef,
        kind: row.linkType
      }));

      if (trace !== null && normalizedLinks.length === 0) {
        normalizedLinks.push({
          id: safeInput.traceId,
          source: `packet_trace://${safeInput.traceId}`,
          kind: "packet_trace"
        });
      }

      return EvidenceTraceOutputSchema.parse({
        tenantId: safeInput.tenantId,
        actorId: safeInput.actorId,
        scope: safeInput.scope,
        traceId: safeInput.traceId,
        links: normalizedLinks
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
        limit: safeInput.limit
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
      const tenantIds = [safeInput.tenantId];
      if (claims.personal_tenant_id && claims.personal_tenant_id !== safeInput.tenantId) {
        tenantIds.push(claims.personal_tenant_id);
      }

      const folders = await prisma.knowledgeFolder.findMany({
        where: { tenantId: { in: tenantIds }, folderKind: "skills", parentId: null },
        orderBy: { updatedAt: "desc" },
        take: 100,
        include: { artifacts: { where: { OR: [{ path: "SKILL.md" }, { name: "SKILL.md" }] }, take: 1 } }
      });

      const visible = folders.filter((folder) => {
        if (claims.personal_tenant_id && folder.tenantId === claims.personal_tenant_id) return true;
        if (folder.scopeType === "org") return true;
        if (folder.scopeType === "individual") return folder.scopeId === claims.sub || folder.createdBy === claims.sub;
        return false;
      });

      return SkillsAvailableOutputSchema.parse({
        skills: visible.map((folder) => ({
          id: folder.id,
          name: folder.name,
          description: folder.description,
          scopeType: folder.scopeType,
          scopeId: folder.scopeId,
          hasSkillMd: folder.artifacts.length > 0
        }))
      });
    },
    "brain_skill_read": async (input) => {
      const safeInput = SkillReadInputSchema.parse(coerceScope(input, claims.sub));
      const folder = await prisma.knowledgeFolder.findFirst({
        where: { id: safeInput.skillId, tenantId: safeInput.tenantId },
        select: { scopeType: true, scopeId: true, createdBy: true, tenantId: true }
      });
      const visible = folder
        ? (claims.personal_tenant_id && folder.tenantId === claims.personal_tenant_id) ||
          folder.scopeType === "org" ||
          (folder.scopeType === "individual" && (folder.scopeId === claims.sub || folder.createdBy === claims.sub))
        : false;
      if (!visible) {
        const error = new Error(`Skill not found: ${safeInput.skillId}`) as Error & { code?: string };
        error.code = "NOT_FOUND";
        throw error;
      }
      const skill = await loadSkill(safeInput.tenantId, safeInput.skillId);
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
      const file = await readSkillFile(
        safeInput.tenantId,
        safeInput.actorId,
        safeInput.scope,
        safeInput.skillId,
        safeInput.path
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
