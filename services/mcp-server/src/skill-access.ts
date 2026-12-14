import type { Claims } from "@one-brain/contracts";
import type { Prisma } from "@one-brain/db";
import { isHiddenFolder, type HiddenResources, type SkillAccess } from "@one-brain/ingest-service";
import { loadHiddenResources } from "./safety.js";

type SkillFolder = { id: string; scopeType: string; scopeId: string; createdBy: string; tenantId: string };

export function isSkillVisibleTo(folder: SkillFolder, claims: Claims, hidden: HiddenResources): boolean {
  if (isHiddenFolder(hidden, folder.id)) return false;
  if (claims.personal_tenant_id && folder.tenantId === claims.personal_tenant_id) return true;
  if (folder.scopeType === "org") return true;
  if (folder.scopeType === "individual") return folder.scopeId === claims.sub || folder.createdBy === claims.sub;
  return false;
}

export function visibleSkillFoldersWhere(claims: Claims,
  hiddenByTenant: Map<string, HiddenResources>): Prisma.KnowledgeFolderWhereInput {
  return {
    folderKind: "skills",
    parentId: null,
    OR: [...hiddenByTenant].map(([tenantId, hidden]): Prisma.KnowledgeFolderWhereInput => ({
      tenantId,
      ...(hidden.allFolders ? { id: { in: [] } } : hidden.folderIds.length ? { id: { notIn: hidden.folderIds } } : {}),
      ...(tenantId === claims.personal_tenant_id ? {} : { OR: [
        { scopeType: "org" },
        { scopeType: "individual", OR: [{ scopeId: claims.sub }, { createdBy: claims.sub }] }
      ] })
    }))
  };
}

export async function loadHiddenByTenant(tenantIds: string[], claims: Claims): Promise<Map<string, HiddenResources>> {
  return new Map(await Promise.all(tenantIds.map(async (tenantId) =>
    [tenantId, await loadHiddenResources(tenantId, claims)] as const)));
}

export function skillAccessFor(claims: Claims, hidden: HiddenResources): SkillAccess {
  return { hidden, actorId: claims.sub, scope: { scopeType: "individual", scopeId: claims.sub } };
}
