import { Prisma } from "@prisma/client";
import { hash } from "./hash.js";

export async function connectorDeletionFingerprint(tx: Prisma.TransactionClient,
  kind: "fact" | "decision" | "task", tenantId: string, recordId: string): Promise<string | null> {
  const origin = kind === "fact"
    ? await tx.factRevision.findFirst({ where: { tenantId, factId: recordId,
      storedBy: { startsWith: "connection:" }, sourceRef: { not: null } },
    orderBy: { captureSeq: "asc" }, select: { sourceRef: true, storedBy: true, key: true } })
    : kind === "decision"
      ? await tx.decisionRevision.findFirst({ where: { tenantId, decisionId: recordId,
        storedBy: { startsWith: "connection:" }, sourceRef: { not: null } },
      orderBy: { revision: "asc" }, select: { sourceRef: true, storedBy: true, title: true } })
      : await tx.taskRevision.findFirst({ where: { tenantId, taskId: recordId,
        storedBy: { startsWith: "connection:" }, sourceRef: { not: null } },
      orderBy: { captureSeq: "asc" }, select: { sourceRef: true, storedBy: true, title: true } });
  if (!origin?.sourceRef || !origin.storedBy) return null;
  const key = "key" in origin ? origin.key : origin.title;
  return hash([kind, origin.sourceRef, origin.storedBy, key]);
}
