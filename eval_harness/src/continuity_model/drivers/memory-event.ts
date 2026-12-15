import { writeScope } from "../model.js";
import { postIngest } from "./ingest-http.js";
import { realScope, recordPayload, realId,
  register, revisionNote, type DriverResult, type Fixture, type WriteOp } from "./fixture.js";

export async function memoryEventWrite(fixture: Fixture, op: WriteOp, exists: boolean): Promise<DriverResult> {
  if (op.record.type === "convention") return { outcome: "unsupported", note: "memory events do not project conventions" };
  const result = await postIngest(fixture, op, "/ingest/memory-events", {
    id: `${fixture.run}-${op.principal}-${op.opKey}`,
    tenantId: fixture.tenants.t1,
    eventType: `${op.record.type}.recorded`,
    scope: realScope(fixture, writeScope(op.principal, op.scope)),
    payloadJson: { ...recordPayload(fixture, op), ...(op.expectedRevision !== null ? { expectedRevision: op.expectedRevision } : {}) },
    idempotencyKey: `${op.principal}-${op.opKey}`
  });
  if (result.outcome === "ok") register(fixture, op.record.id, realId(fixture, op.record.id));
  const note = revisionNote(op, exists);
  return note ? { ...result, note } : result;
}
