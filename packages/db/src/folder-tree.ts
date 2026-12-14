import { Prisma, type PrismaClient } from "@prisma/client";

export async function folderSubtreeIds(db: Pick<PrismaClient, "$queryRaw">, tenantId: string,
  rootIds: string[]): Promise<string[]> {
  if (rootIds.length === 0) return [];
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    WITH RECURSIVE subtree AS (
      SELECT id FROM knowledge_folders WHERE tenant_id = ${tenantId} AND id = ANY(${rootIds}::text[])
      UNION
      SELECT child.id FROM knowledge_folders child
      JOIN subtree ON child.parent_id = subtree.id
      WHERE child.tenant_id = ${tenantId}
    )
    SELECT id FROM subtree`);
  return [...new Set([...rootIds, ...rows.map((row) => row.id)])];
}
