import { writeScope } from "../model.js";
import { classifyStatus } from "./outcome.js";
import { realScope, recordPayload, realId,
  register, revisionFields, tokenFor, type DriverResult, type Fixture, type WriteOp } from "./fixture.js";

const PATHS = { fact: "/ingest/facts", decision: "/ingest/decisions", task: "/ingest/tasks" } as const;

export async function postIngest(fixture: Fixture, op: WriteOp, path: string, body: Record<string, unknown>): Promise<DriverResult> {
  const response = await fetch(`${fixture.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokenFor(fixture, op.principal)}` },
    body: JSON.stringify(body)
  });
  return classifyStatus(response.status, await response.text());
}

export async function ingestHttpWrite(fixture: Fixture, op: WriteOp): Promise<DriverResult> {
  if (op.record.type === "convention") return { outcome: "unsupported", note: "ingest HTTP has no convention route" };
  const body = { ...recordPayload(fixture, op), tenantId: fixture.tenants.t1,
    scope: realScope(fixture, writeScope(op.principal, op.scope)),
    ...revisionFields(op) };
  const result = await postIngest(fixture, op, PATHS[op.record.type], body);
  if (result.outcome === "ok") register(fixture, op.record.id, realId(fixture, op.record.id));
  return result;
}
