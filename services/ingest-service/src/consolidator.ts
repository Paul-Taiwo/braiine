import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@one-brain/db";
import {
  type EventLogRow,
  projectWorkingState,
  projectEvidenceState,
  projectFactDecisionTask,
  projectConventions
} from "./projections.js";

// Re-export everything from projections so the public API stays the same
export {
  type EventLogRow,
  asObject,
  toScopeProjection,
  projectWorkingState,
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
  done: number;
  oldestPendingAgeMs: number | null;
};

async function runProjectionForEvent(tenantId: string, eventId: string): Promise<void> {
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
      actorId: true,
      sourceRef: true,
      payloadJson: true
    }
  });

  if (!event) return;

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

  await projectWorkingState(row);
  await projectEvidenceState(row);
  await projectFactDecisionTask(row);
  await projectConventions(row);
}

// processConsolidationQueue uses raw SQL for FOR UPDATE SKIP LOCKED —
// this is a Postgres advisory lock pattern not supported by Prisma ORM.
export async function processConsolidationQueue(options?: {
  maxJobs?: number;
  tenantId?: string;
  eventId?: string;
}): Promise<number> {
  const maxJobs = options?.maxJobs ?? 25;
  const tenantFilter = options?.tenantId ? Prisma.sql`AND tenant_id = ${options.tenantId}` : Prisma.empty;
  const eventFilter = options?.eventId ? Prisma.sql`AND event_id = ${options.eventId}` : Prisma.empty;
  let processed = 0;

  for (let i = 0; i < maxJobs; i += 1) {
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
            status IN ('pending', 'failed')
            OR (status = 'processing' AND started_at < now() - interval '5 minutes')
          )
          AND attempt_count < 10
          AND available_at <= now()
          ${tenantFilter}
          ${eventFilter}
        ORDER BY available_at ASC, created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE projection_jobs job
      SET status        = 'processing',
          attempt_count = job.attempt_count + 1,
          started_at    = now(),
          updated_at    = now(),
          last_error    = NULL
      FROM next_job
      WHERE job.id = next_job.id
      RETURNING job.id, job.tenant_id, job.event_id, job.attempt_count
    `;

    const job = jobs[0];
    if (!job) break;

    try {
      await runProjectionForEvent(job.tenant_id, job.event_id);
      await prisma.projectionJob.update({
        where: { id: job.id },
        data: { status: "done", finishedAt: new Date() }
      });
      processed += 1;
    } catch (error) {
      const jitter = Math.random() * 2;
      const retryDelaySeconds = Math.min(3600, Math.pow(2, job.attempt_count) + jitter);
      const nextStatus = job.attempt_count >= 10 ? "dead" : "failed";
      await prisma.$executeRaw`
        UPDATE projection_jobs
        SET status       = ${nextStatus},
            last_error   = ${(error as Error).message},
            available_at = now() + make_interval(secs => ${retryDelaySeconds}),
            updated_at   = now()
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
    done: countMap.get("done") ?? 0,
    oldestPendingAgeMs: oldest ? Date.now() - oldest.createdAt.getTime() : null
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
  await prisma.projectionJob.upsert({
    where: { tenantId_eventId: { tenantId: request.tenantId, eventId: request.eventId } },
    create: { id: randomUUID(), tenantId: request.tenantId, eventId: request.eventId, status: "pending" },
    update: {} // no-op if already exists
  });

  if (options.processImmediately ?? true) {
    // Process only the enqueued event to avoid cross-tenant/event races.
    processConsolidationQueue({ maxJobs: 1, tenantId: request.tenantId, eventId: request.eventId })
      .catch((err: unknown) => {
        console.error('[consolidator] processConsolidationQueue failed:', (err as Error).message);
      });
  }
}
