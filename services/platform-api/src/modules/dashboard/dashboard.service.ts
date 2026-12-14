import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { denialFor, loadAclDenials, type AclResourceType } from '../../infra/acl/acl-denials.js';
import { eventResourceAclWhere, eventResourceVisibilityWhere, type Prisma } from '@one-brain/db';
import { continuityNow } from '@one-brain/continuity-writes';
import type { DashboardOverviewDto, ActivityItemDto, ActivityPageDto } from './dto/dashboard-overview.dto.js';

export const ACTIVITY_PAGE_SIZE = 10;

type EventRow = { id: string; eventType: string; actorId: string | null; agentId: string | null; payloadJson: unknown; createdAt: Date };

function activitySummary(event: EventRow): string {
  if (event.eventType === 'knowledge.task_status_changed'
    && event.payloadJson && typeof event.payloadJson === 'object' && !Array.isArray(event.payloadJson)) {
    const payload = event.payloadJson as Record<string, unknown>;
    if (typeof payload.title === 'string'
      && typeof payload.fromStatus === 'string'
      && typeof payload.toStatus === 'string') {
      return `${payload.title}: ${payload.fromStatus} → ${payload.toStatus}`;
    }
  }
  return event.eventType.replace(/\./g, ' ').replace(/_/g, ' ');
}

function visibleScope(tenantId: string, userId: string, personalTenantId?: string) {
  return {
    OR: [
      { tenantId, scopeType: { in: ['org', 'project'] } },
      { tenantId: { in: [...new Set([tenantId, personalTenantId].filter((id): id is string => !!id))] }, scopeType: 'individual', scopeId: userId },
    ],
  };
}

function encodeCursor(row: { id: string; createdAt: Date }): string {
  return Buffer.from(JSON.stringify({ id: row.id, createdAt: row.createdAt.toISOString() })).toString('base64url');
}

function decodeCursor(cursor: string): { id: string; createdAt: Date } {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as { id?: unknown; createdAt?: unknown };
    if (typeof raw.id !== 'string' || typeof raw.createdAt !== 'string') throw new Error('shape');
    const createdAt = new Date(raw.createdAt);
    if (Number.isNaN(createdAt.getTime())) throw new Error('date');
    return { id: raw.id, createdAt };
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  private async visibleEvents(tenantId: string, userId: string, personalTenantId?: string): Promise<Prisma.EventLogWhereInput> {
    const tenantIds = [...new Set([tenantId, personalTenantId].filter((id): id is string => !!id))];
    const denials = await loadAclDenials(this.prisma, tenantIds, userId);
    const visibility = await Promise.all(tenantIds.map((id) => eventResourceVisibilityWhere(id, userId)));
    return { OR: tenantIds.map((id, index): Prisma.EventLogWhereInput => {
      const denied = (type: AclResourceType) => denialFor(denials, id, type);
      const eventDeny = denied('event');
      return { AND: [
        { tenantId: id },
        id === tenantId
          ? { OR: [{ scopeType: { in: ['org', 'project'] } }, { scopeType: 'individual', scopeId: userId }] }
          : { scopeType: 'individual', scopeId: userId },
        eventResourceAclWhere({
          fact: denied('fact'), decision: denied('decision'),
          task: denied('task'), convention: denied('convention'),
          artifact: denied('artifact'), folder: denied('folder'),
        }),
        visibility[index]!,
        eventDeny.all ? { id: { in: [] } }
          : eventDeny.ids.length ? { id: { notIn: eventDeny.ids } } : {},
      ] };
    }) };
  }

  private async mapEventsToActivity(rows: EventRow[]): Promise<ActivityItemDto[]> {
    const agentIds = Array.from(new Set(rows.map((r) => r.agentId).filter((id): id is string => !!id)));
    const agentNames = new Map<string, string>();
    if (agentIds.length > 0) {
      const clients = await this.prisma.client.oAuthClient.findMany({
        where: { id: { in: agentIds } },
        select: { id: true, name: true },
      });
      for (const client of clients) agentNames.set(client.id, client.name);
    }
    return rows.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      actorId: e.actorId,
      agentId: e.agentId,
      agentName: e.agentId ? agentNames.get(e.agentId) ?? null : null,
      summary: activitySummary(e),
      at: e.createdAt.toISOString(),
    }));
  }

  async getActivityPage(tenantId: string, userId: string, personalTenantId: string | undefined, cursor: string | undefined, limit: number): Promise<ActivityPageDto> {
    const take = Math.min(Math.max(limit, 1), 100);
    const visibleEvents = await this.visibleEvents(tenantId, userId, personalTenantId);
    const cursorFilter: Prisma.EventLogWhereInput | null = cursor ? (() => {
      const { id, createdAt } = decodeCursor(cursor);
      return { OR: [
        { createdAt: { lt: createdAt } },
        { createdAt, id: { lt: id } },
      ] };
    })() : null;
    const where: Prisma.EventLogWhereInput = cursorFilter ? { AND: [visibleEvents, cursorFilter] } : visibleEvents;
    const rows = await this.prisma.client.eventLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      select: { id: true, eventType: true, actorId: true, agentId: true, payloadJson: true, createdAt: true },
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const items = await this.mapEventsToActivity(page);
    const nextCursor = hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null;
    return { items, nextCursor };
  }

  async getOverview(tenantId: string, userId: string, personalTenantId?: string): Promise<DashboardOverviewDto> {
    const now = continuityNow();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const visible = visibleScope(tenantId, userId, personalTenantId);
    const visibleEvents = await this.visibleEvents(tenantId, userId, personalTenantId);

    // Run aggregations in parallel
    const [
      resumeCalls,
      openCommitments,
      staleFacts,
      errorEvents,
      failedJobs,
      recentEvents,
      activeSkills,
      sessionsActors,
      teamMembers,
      connectedAgentCount,
      factCount,
      eventLogCount,
    ] = await Promise.all([
      // Successful resume calls by this user in the last 30 days.
      this.prisma.client.eventLog.count({
        where: {
          tenantId,
          actorId: userId,
          eventType: 'tool_call.success',
          sourceRef: 'tool://brain_resume_state',
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      // Direct MCP task writes and browser tasks share this table.
      this.prisma.client.task.count({
        where: { ...visible, status: { notIn: ['done', 'archived'] } },
      }),
      // Stale facts: valid_until approaching (not already expired/archived) or low confidence
      this.prisma.client.fact.count({
        where: {
          AND: [
            visible,
            { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
            { OR: [
              { validUntil: { gt: now, lt: sevenDaysFromNow } },
              { validUntil: null, confidence: { lt: 0.5 } },
            ] },
          ],
        },
      }),
      // Error events (limit 10)
      this.prisma.client.eventLog.findMany({
        where: {
          AND: [visibleEvents, { eventType: { startsWith: 'error.' } }],
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, eventType: true, payloadJson: true, createdAt: true },
      }),
      // Failed and terminal projection jobs (limit 5)
      this.prisma.client.projectionJob.findMany({
        where: { tenantId, status: { in: ['failed', 'dead'] }, eventLog: visibleEvents },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, status: true, lastError: true, createdAt: true },
      }),
      // Recent activity — first page (+1 to know if there's more)
      this.prisma.client.eventLog.findMany({
        where: visibleEvents,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: ACTIVITY_PAGE_SIZE + 1,
        select: { id: true, eventType: true, actorId: true, agentId: true, payloadJson: true, createdAt: true },
      }),
      // Active skills count — one per top-level skill folder, not per file
      // inside it (a skill is a folder; its SKILL.md + reference docs +
      // scripts are all artifacts under that folder).
      this.prisma.client.knowledgeFolder.count({
        where: { ...visible, folderKind: 'skills', parentId: null },
      }),
      // Distinct actors this week (proxy for sessions)
      this.prisma.client.eventLog.findMany({
        where: { AND: [visibleEvents, { createdAt: { gte: sevenDaysAgo }, actorId: { not: null } }] },
        distinct: ['actorId'],
        select: { actorId: true },
      }),
      // Team member count
      this.prisma.client.userTenantMembership.count({
        where: { tenantId },
      }),
      // Has at least one MCP-connected agent (any active OAuth refresh token).
      this.prisma.client.refreshToken.count({
        where: { tenantId, userId, revokedAt: null, oauthClientId: { not: null } },
      }),
      // Has knowledge (any fact)
      this.prisma.client.fact.count({ where: visible }),
      // Has first event
      this.prisma.client.eventLog.count({ where: visibleEvents }),
    ]);

    // Merge error events and failed jobs into exceptions
    const exceptions: DashboardOverviewDto['exceptions'] = [
      ...errorEvents.map((e) => ({
        id: e.id,
        type: e.eventType,
        message: typeof (e.payloadJson as Record<string, unknown>)?.message === 'string'
          ? (e.payloadJson as Record<string, unknown>).message as string
          : e.eventType,
        at: e.createdAt.toISOString(),
      })),
      ...failedJobs.map((j) => ({
        id: j.id,
        type: `projection_job.${j.status}`,
        message: j.lastError ?? 'Projection job failed',
        at: j.createdAt.toISOString(),
      })),
    ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, 10);

    const firstPageRows = recentEvents.slice(0, ACTIVITY_PAGE_SIZE);
    const hasMore = recentEvents.length > ACTIVITY_PAGE_SIZE;
    const recentActivityItems = await this.mapEventsToActivity(firstPageRows);
    const recentActivityCursor = hasMore && firstPageRows.length > 0
      ? encodeCursor(firstPageRows[firstPageRows.length - 1])
      : null;

    const quickActions: DashboardOverviewDto['quickActions'] = [];
    if (staleFacts > 0) {
      quickActions.push({ label: 'Stale facts need review', count: staleFacts, href: '/knowledge?filter=stale' });
    }
    if (openCommitments > 0) {
      quickActions.push({ label: 'Open work', count: openCommitments, href: '/knowledge?type=task' });
    }
    if (failedJobs.length > 0) {
      quickActions.push({ label: 'Failed projections', count: failedJobs.length, href: '/knowledge?filter=errors' });
    }

    return {
      continuityHealth: {
        resumeCalls,
        openCommitments,
        staleFacts,
      },
      exceptions,
      recentActivity: { items: recentActivityItems, nextCursor: recentActivityCursor },
      quickActions,
      stats: {
        activeSkills,
        sessionsThisWeek: sessionsActors.length,
        teamMembers,
      },
      onboarding: {
        hasConnectedAgent: connectedAgentCount > 0,
        hasKnowledge: factCount > 0,
        hasFirstEvent: eventLogCount > 0,
      },
    };
  }
}
