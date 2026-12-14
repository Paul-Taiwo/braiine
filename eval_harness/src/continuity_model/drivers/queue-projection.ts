import { dispatchToolCall } from "@one-brain/mcp-server";
import { prisma } from "@one-brain/ingest-service";
import { writeScope } from "../model.js";
import { attempt, classifyError } from "./outcome.js";
import {
  claimsFor,
  realScope,
  recordPayload,
  realId,
  register,
  revisionNote,
  settleProjections,
  type DriverResult,
  type Fixture,
  type WriteOp
} from "./fixture.js";

export async function queueProjectionWrite(fixture: Fixture, op: WriteOp, exists: boolean): Promise<DriverResult> {
  const note = revisionNote(op, exists);
  let eventId: string | null = null;
  const result = await attempt(async () => {
    const response = await dispatchToolCall({ tool: "brain_capture_event", input: {
      tenantId: fixture.tenants.t1,
      scope: realScope(fixture, writeScope(op.principal, op.scope)),
      eventType: `${op.record.type}.recorded`,
      payload: { ...recordPayload(fixture, op),
        ...(op.expectedRevision !== null ? { expectedRevision: op.expectedRevision } : {}) },
      provenance: { idempotencyKey: `${fixture.run}-${op.principal}-${op.opKey}` }
    } }, undefined, { claims: claimsFor(fixture, op.principal) });
    eventId = (response.output as { eventId: string }).eventId;
  }, note);
  if (result.outcome !== "ok" || eventId === null) return result;
  await settleProjections(fixture);
  const job = await prisma.projectionJob.findFirst({ where: { tenantId: fixture.tenants.t1, eventId },
    select: { status: true, lastError: true } });
  if (job && job.status !== "done") {
    const failed = classifyError(new Error(job.lastError ?? job.status));
    return { ...failed, note: [note, failed.note].filter(Boolean).join("; ") };
  }
  if (op.record.type !== "convention") register(fixture, op.record.id, realId(fixture, op.record.id));
  return result;
}
