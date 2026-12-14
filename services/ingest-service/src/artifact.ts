import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import matter from "gray-matter";
import { commitArtifactCreate, prepareArtifactCreate,
  queueArtifactStorageCleanup, releaseArtifactStorageCleanup } from "@one-brain/continuity-writes";
import { embedText, toVectorLiteral } from "@one-brain/embeddings";
import { getObject, putObject } from "@one-brain/storage";
import { prisma, type ScopedLocator } from "./db.js";

export type ArtifactType = "skill" | "doc" | "data" | "template" | "persona";
export type ArtifactVisibility = "private" | "project" | "org";

export type ArtifactCreate = {
  id: string;
  tenantId: string;
  name: string;
  artifactType: ArtifactType;
  mimeType: string;
  content: string;
  visibility: ArtifactVisibility;
  scope: ScopedLocator;
  storedBy: string;
  description?: string;
  folderId?: string;
  path?: string;
  index?: boolean;
};

export type HiddenResources = { allArtifacts: boolean; artifactIds: string[]; allFolders: boolean; folderIds: string[] };

const NOTHING_HIDDEN: HiddenResources = { allArtifacts: false, artifactIds: [], allFolders: false, folderIds: [] };

export function isHiddenFolder(hidden: HiddenResources, folderId: string): boolean {
  return hidden.allFolders || hidden.folderIds.includes(folderId);
}

export function isHiddenArtifact(hidden: HiddenResources, artifact: { id: string; folderId: string | null }): boolean {
  return hidden.allArtifacts || hidden.artifactIds.includes(artifact.id)
    || (artifact.folderId !== null && isHiddenFolder(hidden, artifact.folderId));
}

function visibleArtifactWhere(hidden: HiddenResources): Prisma.ArtifactWhereInput {
  if (hidden.allArtifacts) return { id: { in: [] } };
  return { AND: [
    hidden.artifactIds.length ? { id: { notIn: hidden.artifactIds } } : {},
    hidden.allFolders ? { folderId: null }
      : hidden.folderIds.length ? { OR: [{ folderId: null }, { folderId: { notIn: hidden.folderIds } }] } : {}
  ] };
}

export type SkillAccess = { hidden: HiddenResources; actorId: string; scope: ScopedLocator };

export type ArtifactListOptions = {
  type?: ArtifactType;
  limit?: number;
  hidden?: HiddenResources;
};

export type ParsedSkillMeta = {
  name?: string;
  description?: string;
  allowedTools?: string[];
  metadata?: Record<string, unknown>;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
};

function sanitizeFileName(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "artifact";
}

function splitIntoChunks(content: string, wordsPerChunk = 400): string[] {
  const words = content.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const chunks: string[] = [];
  for (let index = 0; index < words.length; index += wordsPerChunk) {
    chunks.push(words.slice(index, index + wordsPerChunk).join(" "));
  }
  return chunks;
}

function toStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string") return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  return undefined;
}

function toArguments(value: unknown): ParsedSkillMeta["arguments"] {
  if (!Array.isArray(value)) return undefined;
  const args: NonNullable<ParsedSkillMeta["arguments"]> = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      args.push({ name: entry });
    } else if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string") {
      const record = entry as Record<string, unknown>;
      args.push({
        name: record.name as string,
        description: typeof record.description === "string" ? record.description : undefined,
        required: typeof record.required === "boolean" ? record.required : undefined
      });
    }
  }
  return args.length > 0 ? args : undefined;
}

export type ParsedSkillFrontmatter = {
  data: Record<string, unknown>;
  body: string;
  meta: ParsedSkillMeta;
};

export function parseSkillFrontmatterRaw(content: string): ParsedSkillFrontmatter {
  const result = matter(content);
  const data = (result.data ?? {}) as Record<string, unknown>;

  const allowed = data["allowed-tools"] ?? data.allowedTools;
  const meta: ParsedSkillMeta = {
    name: typeof data.name === "string" ? data.name : undefined,
    description: typeof data.description === "string" ? data.description : undefined,
    allowedTools: toStringArray(allowed),
    metadata:
      data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
        ? (data.metadata as Record<string, unknown>)
        : undefined,
    arguments: toArguments(data.arguments)
  };

  return { data, body: result.content, meta };
}

export function parseSkillFrontmatter(content: string): ParsedSkillMeta {
  return parseSkillFrontmatterRaw(content).meta;
}

export type PreparedArtifactChunk = {
  sourceId: string;
  chunkText: string;
  embedding: string;
  metadataJson: string;
};

export function artifactMetadata(value: Prisma.JsonValue): Prisma.JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function pendingArtifactStorageDeletes(value: Prisma.JsonValue): string[] {
  const pending = artifactMetadata(value).pendingStorageDeletes;
  return Array.isArray(pending) ? pending.filter((key): key is string => typeof key === "string") : [];
}

export async function queueLegacyArtifactStorageCleanup(tenantId: string, artifactId: string): Promise<void> {
  const artifact = await prisma.artifact.findUnique({ where: { tenantId_id: { tenantId, id: artifactId } } });
  if (!artifact) return;
  const prefix = `${tenantId}/artifacts/${artifactId}/`;
  for (const key of pendingArtifactStorageDeletes(artifact.parsedMeta)) {
    if (key === artifact.storageKey || !key.startsWith(prefix)) continue;
    await queueArtifactStorageCleanup(tenantId, key);
    await releaseArtifactStorageCleanup(tenantId, key);
  }
}

export async function prepareArtifactChunks(input: {
  artifactId: string;
  tenantId: string;
  content: string;
}): Promise<PreparedArtifactChunk[]> {
  const chunks = splitIntoChunks(input.content);
  return Promise.all(chunks.map(async (chunkText, index) => ({
    sourceId: `${input.artifactId}:chunk:${index}`,
    chunkText,
    embedding: toVectorLiteral(await embedText(chunkText)),
    metadataJson: JSON.stringify({
        artifactId: input.artifactId,
        chunkIndex: index,
        citation: `artifact://${input.artifactId}`,
        updatedAt: new Date().toISOString()
      })
  })));
}

export async function createArtifact(input: ArtifactCreate): Promise<{ id: string }> {
  const baseName = sanitizeFileName(input.name);
  const storageKey = `${input.tenantId}/artifacts/${input.id}/revisions/${randomUUID()}-${baseName}`;
  const parsedMeta =
    input.artifactType === "skill"
      ? parseSkillFrontmatter(input.content)
      : {};
  const description = input.description ?? (typeof parsedMeta.description === "string" ? parsedMeta.description : null);
  const principal = { kind: "user" as const, userId: input.storedBy };
  const prepared = await prepareArtifactCreate({ tenantId: input.tenantId,
    artifactId: input.id, name: input.name, description,
    artifactType: input.artifactType, mimeType: input.mimeType,
    storageKey, contentHash: createHash("sha256").update(input.content).digest("hex"),
    sizeBytes: Buffer.byteLength(input.content, "utf-8"),
    visibility: input.visibility, scope: input.scope,
    parsedMeta: JSON.parse(JSON.stringify(parsedMeta)) as Record<string, unknown>,
    storedBy: input.storedBy, folderId: input.folderId ?? null,
    path: input.path ?? null, shouldIndex: input.index ?? true,
    operationKey: `artifact:create:${input.tenantId}:${input.id}`, principal });
  await queueArtifactStorageCleanup(input.tenantId, storageKey);
  try {
    await putObject(storageKey, input.content, input.mimeType);
    const result = await commitArtifactCreate(prepared);
    if (result.alreadyApplied) {
      await releaseArtifactStorageCleanup(input.tenantId, storageKey);
      return { id: result.id };
    }
  } catch (error) {
    await releaseArtifactStorageCleanup(input.tenantId, storageKey);
    throw error;
  }
  return { id: input.id };
}

export async function listArtifacts(
  tenantId: string,
  actorId: string,
  scope: ScopedLocator,
  options?: ArtifactListOptions
) {
  const visibilityClauses: Prisma.ArtifactWhereInput[] = [
    { visibility: "private", storedBy: actorId },
    { visibility: "org" }
  ];

  if (scope.projectId) {
    visibilityClauses.push({ visibility: "project", projectId: scope.projectId });
  }

  return prisma.artifact.findMany({
    where: {
      tenantId,
      ...(options?.type ? { artifactType: options.type } : {}),
      OR: visibilityClauses,
      ...visibleArtifactWhere(options?.hidden ?? NOTHING_HIDDEN)
    },
    orderBy: { createdAt: "desc" },
    take: options?.limit ?? 50
  });
}

export function canReadArtifact(record: {
  visibility: string;
  storedBy: string | null;
  projectId: string | null;
  scopeType: string;
  scopeId: string;
}, actorId: string, scope: ScopedLocator): boolean {
  if (record.visibility === "org") return true;
  if (record.visibility === "private") return record.storedBy === actorId;
  if (record.visibility === "project") {
    return typeof scope.projectId === "string" && scope.projectId.length > 0 && record.projectId === scope.projectId;
  }
  return false;
}

export async function readArtifact(tenantId: string, actorId: string, scope: ScopedLocator, artifactId: string) {
  const record = await prisma.artifact.findFirst({
    where: { id: artifactId, tenantId }
  });

  if (!record) {
    const error = new Error(`Artifact not found: ${artifactId}`) as Error & { code?: string };
    error.code = "NOT_FOUND";
    throw error;
  }

  if (!canReadArtifact(record, actorId, scope)) {
    const error = new Error("Artifact is not visible to this actor in the provided scope") as Error & { code?: string };
    error.code = "UNAUTHORIZED_SCOPE";
    throw error;
  }

  const { body } = await getObject(record.storageKey);
  return { record, content: body };
}

export type SkillManifestEntry = {
  artifactId: string;
  path: string;
  sizeBytes: number;
  mimeType: string;
};

export type LoadedSkill = {
  folderId: string;
  name: string;
  description: string | null;
  frontmatter: Record<string, unknown>;
  meta: ParsedSkillMeta;
  body: string;
  skillMdArtifactId: string;
  manifest: SkillManifestEntry[];
};

async function collectSkillSubtree(
  tenantId: string,
  rootFolderId: string,
  hidden: HiddenResources
): Promise<{ folderPathById: Map<string, string>; folderIds: string[] }> {
  const folderPathById = new Map<string, string>([[rootFolderId, ""]]);
  const folderIds: string[] = [rootFolderId];
  let frontier: string[] = [rootFolderId];
  while (frontier.length > 0) {
    const children = await prisma.knowledgeFolder.findMany({
      where: { tenantId, parentId: { in: frontier } },
      select: { id: true, name: true, parentId: true }
    });
    if (children.length === 0) break;
    const next: string[] = [];
    for (const c of children) {
      if (isHiddenFolder(hidden, c.id)) continue;
      const parentPath = folderPathById.get(c.parentId ?? "") ?? "";
      const path = parentPath ? `${parentPath}/${c.name}` : c.name;
      folderPathById.set(c.id, path);
      folderIds.push(c.id);
      next.push(c.id);
    }
    frontier = next;
  }
  return { folderPathById, folderIds };
}

function virtualPathFor(artifact: { path: string | null; name: string; folderId: string | null }, folderPathById: Map<string, string>): string {
  if (artifact.path) return artifact.path;
  const folderPath = artifact.folderId ? folderPathById.get(artifact.folderId) ?? "" : "";
  return folderPath ? `${folderPath}/${artifact.name}` : artifact.name;
}

export async function loadSkill(tenantId: string, folderId: string, access?: SkillAccess): Promise<LoadedSkill> {
  const hidden = access?.hidden ?? NOTHING_HIDDEN;
  const folder = await prisma.knowledgeFolder.findFirst({
    where: { id: folderId, tenantId, folderKind: "skills" }
  });
  if (!folder || isHiddenFolder(hidden, folderId)) {
    const error = new Error(`Skill not found: ${folderId}`) as Error & { code?: string };
    error.code = "NOT_FOUND";
    throw error;
  }

  const { folderPathById, folderIds } = await collectSkillSubtree(tenantId, folderId, hidden);
  const artifacts = (await prisma.artifact.findMany({
    where: { tenantId, folderId: { in: folderIds } },
    orderBy: { createdAt: "asc" }
  })).filter((artifact) => !isHiddenArtifact(hidden, artifact)
    && (!access || canReadArtifact(artifact, access.actorId, access.scope)));

  const skillMd = artifacts.find((a) => virtualPathFor(a, folderPathById) === "SKILL.md")
    ?? artifacts.find((a) => a.name === "SKILL.md" && a.folderId === folderId);
  if (!skillMd) {
    const error = new Error(`Skill folder ${folderId} has no SKILL.md`) as Error & { code?: string };
    error.code = "SKILL_INVALID";
    throw error;
  }

  const { body: bytes } = await getObject(skillMd.storageKey);
  const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf-8");
  const parsed = parseSkillFrontmatterRaw(text);

  const manifest: SkillManifestEntry[] = artifacts
    .filter((a) => a.id !== skillMd.id)
    .map((a) => ({
      artifactId: a.id,
      path: virtualPathFor(a, folderPathById),
      sizeBytes: Number(a.sizeBytes),
      mimeType: a.mimeType
    }));

  return {
    folderId: folder.id,
    name: parsed.meta.name ?? folder.name,
    description: parsed.meta.description ?? folder.description,
    frontmatter: parsed.data,
    meta: parsed.meta,
    body: parsed.body,
    skillMdArtifactId: skillMd.id,
    manifest
  };
}

export async function readSkillFile(
  tenantId: string,
  actorId: string,
  scope: ScopedLocator,
  folderId: string,
  path: string,
  hidden: HiddenResources = NOTHING_HIDDEN
): Promise<{ artifactId: string; path: string; mimeType: string; content: Buffer | string }> {
  const folder = await prisma.knowledgeFolder.findFirst({
    where: { id: folderId, tenantId, folderKind: "skills" }
  });
  if (!folder || isHiddenFolder(hidden, folderId)) {
    const error = new Error(`Skill not found: ${folderId}`) as Error & { code?: string };
    error.code = "NOT_FOUND";
    throw error;
  }

  const { folderPathById, folderIds } = await collectSkillSubtree(tenantId, folderId, hidden);
  const artifacts = (await prisma.artifact.findMany({
    where: { tenantId, folderId: { in: folderIds } }
  })).filter((artifact) => !isHiddenArtifact(hidden, artifact));

  const record = artifacts.find((a) => virtualPathFor(a, folderPathById) === path)
    ?? (path.includes("/") ? null : artifacts.find((a) => a.name === path && a.folderId === folderId));
  if (!record) {
    const error = new Error(`Skill file not found: ${path}`) as Error & { code?: string };
    error.code = "NOT_FOUND";
    throw error;
  }

  if (!canReadArtifact(record, actorId, scope)) {
    const error = new Error("Artifact is not visible to this actor in the provided scope") as Error & { code?: string };
    error.code = "UNAUTHORIZED_SCOPE";
    throw error;
  }

  const { body } = await getObject(record.storageKey);
  return { artifactId: record.id, path: virtualPathFor(record, folderPathById), mimeType: record.mimeType, content: body };
}
