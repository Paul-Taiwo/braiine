import type { Claims } from "@one-brain/contracts";
import { loadSkill, prisma } from "@one-brain/ingest-service";

export const SKILL_PROMPT_PREFIX = "brain/";

export type SkillPromptInfo = {
  name: string;
  description: string | null;
  arguments: Array<{ name: string; description?: string; required?: boolean }>;
  folderId: string;
  skillSlug: string;
};

function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function tenantIdsForClaims(claims: Claims): string[] {
  const ids = [claims.tenant_id];
  if (claims.personal_tenant_id && claims.personal_tenant_id !== claims.tenant_id) {
    ids.push(claims.personal_tenant_id);
  }
  return ids;
}

function isSkillVisibleTo(
  folder: { scopeType: string; scopeId: string; createdBy: string; tenantId: string },
  claims: Claims,
): boolean {
  if (claims.personal_tenant_id && folder.tenantId === claims.personal_tenant_id) return true;
  if (folder.scopeType === "org") return true;
  if (folder.scopeType === "individual") return folder.scopeId === claims.sub || folder.createdBy === claims.sub;
  return false;
}

export async function listSkillPrompts(claims: Claims): Promise<SkillPromptInfo[]> {
  const folders = await prisma.knowledgeFolder.findMany({
    where: {
      tenantId: { in: tenantIdsForClaims(claims) },
      folderKind: "skills",
      parentId: null,
    },
    orderBy: { updatedAt: "desc" },
  });

  const visible = folders.filter((f) => isSkillVisibleTo(f, claims));

  const infos: SkillPromptInfo[] = [];
  for (const folder of visible) {
    const slug = slugify(folder.name);
    if (!slug) continue;
    let args: SkillPromptInfo["arguments"] = [];
    let description: string | null = folder.description;
    try {
      const loaded = await loadSkill(folder.tenantId, folder.id);
      args = loaded.meta.arguments ?? [];
      description = loaded.description ?? folder.description;
    } catch {
      // SKILL.md missing — surface folder anyway
    }
    infos.push({
      name: `${SKILL_PROMPT_PREFIX}${slug}`,
      description,
      arguments: args,
      folderId: folder.id,
      skillSlug: slug,
    });
  }

  return infos;
}

export type SkillPromptResult = {
  description: string | null;
  folderId: string;
  skillName: string;
  messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
};

export async function getSkillPrompt(
  promptName: string,
  args: Record<string, string> | undefined,
  claims: Claims,
): Promise<SkillPromptResult> {
  const slug = promptName.startsWith(SKILL_PROMPT_PREFIX)
    ? promptName.slice(SKILL_PROMPT_PREFIX.length)
    : promptName;

  const all = await listSkillPrompts(claims);
  const match = all.find((info) => info.skillSlug === slug);
  if (!match) {
    throw new Error(`Skill prompt not found: ${promptName}`);
  }

  const skill = await loadSkill(claims.tenant_id, match.folderId);

  const argLines =
    args && Object.keys(args).length > 0
      ? "\n\nArguments provided by the user:\n" +
        Object.entries(args)
          .map(([key, value]) => `- ${key}: ${value}`)
          .join("\n")
      : "";

  const manifestLines =
    skill.manifest.length > 0
      ? "\n\nThis skill ships with the following sub-files. Load any of them on-demand by calling brain_skill_file with the path:\n" +
        skill.manifest.map((entry) => `- ${entry.path} (${entry.mimeType}, ${entry.sizeBytes} bytes)`).join("\n")
      : "";

  const text = `${skill.body}${argLines}${manifestLines}`;

  return {
    description: skill.description,
    folderId: skill.folderId,
    skillName: skill.name,
    messages: [
      {
        role: "user",
        content: { type: "text", text },
      },
    ],
  };
}
