import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import { ContinuityWriteError, continuityNow, formatContinuityError } from "@one-brain/continuity-writes";
import { projectQueuedRecord } from "./command-projection.js";
import {
  type EventLogRow,
  projectWorkingState,
  projectEvidenceState,
} from "./projections.js";

export {
  type EventLogRow,
  asObject,
  toScopeProjection,
  projectEvidenceState,
  projectFactDecisionTask,
  projectConventions
} from "./projections.js";

export type ConsolidationRequest = {
  tenantId: string;
  eventId: string;
};

export type ConsolidationEnqueueOptions = {
  processImmediately?: boolean;
};

export type ProjectionQueueStats = {
  pending: number;
  processing: number;
  failed: number;
  dead: number;
  done: number;
  oldestPendingAgeMs: number | null;
};

async function dispatchProjectionOutbox(options?: { tenantId?: string; eventId?: string }): Promise<void> {
  const rows = await prisma.continuityOutbox.findMany({ where: { queueName: "projection", status: "pending",
    availableAt: { lte: continuityNow() },
    ...(options?.tenantId ? { tenantId: options.tenantId } : {}),
    ...(options?.eventId ? { jobKey: options.eventId } : {}) },
    orderBy: { createdAt: "asc" }, take: 25 });
  for (const row of rows) {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.continuityOutbox.updateMany({ where: { id: row.id, status: "pending" },
        data: { status: "dispatching" } });
      if (claimed.count === 0) return;
      await tx.projectionJob.upsert({ where: { tenantId_eventId: { tenantId: row.tenantId, eventId: row.jobKey } },
        create: { id: randomUUID(), tenantId: row.tenantId, eventId: row.jobKey,
          status: "pending", createdAt: continuityNow(), updatedAt: continuityNow(), availableAt: continuityNow() },
        update: {} });
      await tx.continuityOutbox.update({ where: { id: row.id },
        data: { status: "sent", sentAt: continuityNow() } });
    });
  }
}

async function runProjectionForEvent(tenantId: string, eventId: string, options?: {
  afterRecordWrite?: () => void | Promise<void>;
}): Promise<void> {
  const event = await prisma.eventLog.findFirst({
    where: { tenantId, id: eventId },
    select: {
      id: true,
      tenantId: true,
      scopeType: true,
      scopeId: true,
      projectId: true,
      workflowId: true,
      entityId: true,
      eventType: true,
      kind: true,
      actorId: true,
      sourceRef: true,
      payloadJson: true
    }
  });

  if (!event || event.kind === null) {
    throw new ContinuityWriteError("PROJECTION_UNCERTAIN", "The command event kind is unavailable");
  }
  if (event.kind !== "command") return;

  const row: EventLogRow = {
    id: event.id,
    tenant_id: event.tenantId,
    scope_type: event.scopeType as EventLogRow["scope_type"],
    scope_id: event.scopeId,
    project_id: event.projectId,
    workflow_id: event.workflowId,
    entity_id: event.entityId,
    event_type: event.eventType,
    actor_id: event.actorId,
    source_ref: event.sourceRef,
    payload_json: event.payloadJson as Record<string, unknown>
  };

  const projected = await projectQueuedRecord({ id: row.id, tenantId: row.tenant_id,
    actorId: row.actor_id, eventType: row.event_type, sourceRef: row.source_ref,
    scope: { scopeType: row.scope_type, scopeId: row.scope_id, projectId: row.project_id },
    payload: row.payload_json, workflowId: row.workflow_id, entityId: row.entity_id }, options);
  if (!projected && !/^(fact|decision|task|convention)(\.|$)/.test(row.event_type)) {
    await projectWorkingState(row);
  }
  await projectEvidenceState(row);
}

async function versionConflictTargetMissing(tenantId: string, eventId: string): Promise<boolean> {
  const event = await prisma.eventLog.findFirst({ where: { tenantId, id: eventId },
    select: { eventType: true, payloadJson: true } });
  if (!event) return false;
  const payload = event.payloadJson as Record<string, unknown>;
  const kind = event.eventType.split(".")[0];
  const id = typeof payload.id === "string" ? payload.id : `${kind}_${eventId}`;
  if (kind === "fact") return (await prisma.fact.count({ where: { tenantId, id } })) === 0;
  if (kind === "decision") return (await prisma.decision.count({ where: { tenantId, id } })) === 0;
  if (kind === "task") return (await prisma.task.count({ where: { tenantId, id } })) === 0;
  return false;
}

export async function processConsolidationQueue(options?: {
  maxJobs?: number;
  tenantId?: string;
  eventId?: string;
  afterRecordWrite?: () => void | Promise<void>;
}): Promise<number> {
  await dispatchProjectionOutbox(options);
  const maxJobs = options?.maxJobs ?? 25;
  const tenantFilter = options?.tenantId ? Prisma.sql`AND tenant_id = ${options.tenantId}` : Prisma.empty;
  const eventFilter = options?.eventId ? Prisma.sql`AND event_id = ${options.eventId}` : Prisma.empty;
  let processed = 0;

  for (let i = 0; i < maxJobs; i += 1) {
    const now = continuityNow();
    const jobs = await prisma.$queryRaw<Array<{
      id: string;
      tenant_id: string;
      event_id: string;
      attempt_count: number;
    }>>`
      WITH next_job AS (
        SELECT id
        FROM projection_jobs
        WHERE (
            status = 'pending'
            OR (status = 'failed' AND available_at <= ${now})
            OR (status = 'processing' AND started_at < ${new Date(now.getTime() - 5 * 60 * 1000)})
          )
          AND attempt_count < 10
          ${tenantFilter}
          ${eventFilter}
        ORDER BY available_at ASC, created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE projection_jobs job
      SET status        = 'processing',
          attempt_count = job.attempt_count + 1,
          started_at    = ${now},
          updated_at    = ${now},
          last_error    = NULL
      FROM next_job
      WHERE job.id = next_job.id
      RETURNING job.id, job.tenant_id, job.event_id, job.attempt_count
    `;

    const job = jobs[0];
    if (!job) break;

    try {
      await runProjectionForEvent(job.tenant_id, job.event_id, options);
      await prisma.projectionJob.update({
        where: { id: job.id },
        data: { status: "done", finishedAt: continuityNow() }
      });
      processed += 1;
    } catch (error) {
      const jitter = Math.random() * 2;
      const retryDelaySeconds = Math.min(3600, Math.pow(2, job.attempt_count) + jitter);
      const code = (error as { code?: string }).code;
      const versionConflict = code === "VERSION_CONFLICT" || (error as Error).message.startsWith("VERSION_CONFLICT:");
      const missingTarget = versionConflict && await versionConflictTargetMissing(job.tenant_id, job.event_id);
      const permanent = (versionConflict && !missingTarget) || code === "PROJECTION_UNCERTAIN"
        || code === "UNAUTHORIZED_SCOPE" || code === "IDEMPOTENCY_CONFLICT"
        || code === "STALE_FACT_WRITE"
        || (error as Error).message.startsWith("PROJECTION_UNCERTAIN:")
        || (error as Error).message.startsWith("STALE_FACT_WRITE:");
      const nextStatus = permanent || job.attempt_count >= 10 ? "dead" : "failed";
      await prisma.$executeRaw`
        UPDATE projection_jobs
        SET status       = ${nextStatus},
            last_error   = ${formatContinuityError(error)},
            available_at = ${new Date(continuityNow().getTime() + retryDelaySeconds * 1000)},
            updated_at   = ${continuityNow()}
        WHERE id = ${job.id}
      `;
    }
  }

  return processed;
}

export async function getProjectionQueueStats(tenantId: string): Promise<ProjectionQueueStats> {
  const counts = await prisma.projectionJob.groupBy({
    by: ["status"],
    where: { tenantId },
    _count: { id: true }
  });

  const countMap = new Map(counts.map((r) => [r.status, r._count.id]));

  const oldest = await prisma.projectionJob.findFirst({
    where: { tenantId, status: { in: ["pending", "failed"] } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true }
  });

  return {
    pending: countMap.get("pending") ?? 0,
    processing: countMap.get("processing") ?? 0,
    failed: countMap.get("failed") ?? 0,
    dead: countMap.get("dead") ?? 0,
    done: countMap.get("done") ?? 0,
    oldestPendingAgeMs: oldest ? continuityNow().getTime() - oldest.createdAt.getTime() : null
  };
}

export async function getProjectionFreshnessLagMs(tenantId: string, eventId: string): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ lagMs: number | null }>>`
    SELECT
      CASE
        WHEN ev.created_at IS NULL OR es.updated_at IS NULL THEN NULL
        ELSE (EXTRACT(EPOCH FROM (es.updated_at - ev.created_at)) * 1000)::int
      END AS "lagMs"
    FROM event_log ev
    LEFT JOIN evidence_state es
      ON es.tenant_id = ev.tenant_id
     AND es.event_id  = ev.id
    WHERE ev.tenant_id = ${tenantId} AND ev.id = ${eventId}
    LIMIT 1
  `;
  return rows[0]?.lagMs ?? null;
}

export async function enqueueConsolidation(request: ConsolidationRequest, options: ConsolidationEnqueueOptions = {}): Promise<void> {
  const command = await prisma.eventLog.findFirst({ where: { tenantId: request.tenantId, id: request.eventId },
    select: { kind: true } });
  if (command?.kind === null) {
    throw new ContinuityWriteError("PROJECTION_UNCERTAIN", "The command event kind is unavailable");
  }
  if (command?.kind !== "command") return;
  await dispatchProjectionOutbox(request);

  if (options.processImmediately ?? true) {
    processConsolidationQueue({ maxJobs: 1, tenantId: request.tenantId, eventId: request.eventId })
      .catch((err: unknown) => {
        console.error('[consolidator] processConsolidationQueue failed:', (err as Error).message);
      });
  }
}
