import { createHash } from "node:crypto";

export function connectorClaimFingerprint(kind: "fact" | "decision" | "task", sourceRef: string,
  storedBy: string, claimKey: string): string {
  return createHash("sha256").update(JSON.stringify([kind, sourceRef, storedBy, claimKey])).digest("hex");
}
