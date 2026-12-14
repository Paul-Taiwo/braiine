import type { MemoryEventWrite } from "@one-brain/contracts";

export type MemoryEventScope = NonNullable<MemoryEventWrite["scope"]>;

export function memoryEventScope(event: Pick<MemoryEventWrite, "tenantId" | "actorId" | "scope">): MemoryEventScope {
  return event.scope ?? (event.actorId
    ? { scopeType: "individual", scopeId: event.actorId }
    : { scopeType: "org", scopeId: event.tenantId });
}
