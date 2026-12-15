import type { PrismaService } from '../../infra/prisma/prisma.service.js';

export { CONNECTOR_FOLDER_KIND } from '@one-brain/continuity-writes';

export type FolderSource = { kind: string; rootId: string; lastSyncedAt: string | null };

export async function folderSources(prisma: PrismaService, folderIds: string[]): Promise<Map<string, FolderSource>> {
  if (folderIds.length === 0) return new Map();
  const roots = await prisma.client.syncRoot.findMany({
    where: { folderId: { in: folderIds } },
    select: { id: true, folderId: true, lastSyncedAt: true, connection: { select: { kind: true } } },
  });
  return new Map(roots.flatMap((root) => root.folderId
    ? [[root.folderId, { kind: root.connection.kind, rootId: root.id,
      lastSyncedAt: root.lastSyncedAt?.toISOString() ?? null }] as const]
    : []));
}

export type ArtifactRef = { tenantId: string; artifactId: string };

export function artifactRefKey(ref: ArtifactRef): string {
  return `${ref.tenantId}:${ref.artifactId}`;
}

export async function syncedSourceUrls(prisma: PrismaService, refs: ArtifactRef[]): Promise<Map<string, string>> {
  if (refs.length === 0) return new Map();
  const documents = await prisma.client.syncedDocument.findMany({
    where: {
      tenantId: { in: [...new Set(refs.map((r) => r.tenantId))] },
      artifactId: { in: [...new Set(refs.map((r) => r.artifactId))] },
      deletedAt: null,
      externalUrl: { not: null },
    },
    select: { tenantId: true, artifactId: true, externalUrl: true },
  });
  return new Map(documents.map((d) => [artifactRefKey(d), d.externalUrl!]));
}
