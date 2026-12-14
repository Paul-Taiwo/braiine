import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { DashboardOverviewDto, ActivityItemDto, ActivityPageDto } from './dto/dashboard-overview.dto.js';

export const ACTIVITY_PAGE_SIZE = 10;

type EventRow = { id: string; eventType: string; actorId: string | null; agentId: string | null; createdAt: Date };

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
      summary: e.eventType.replace(/\./g, ' ').replace(/_/g, ' '),
      at: e.createdAt.toISOString(),
    }));
  }

  async getActivityPage(tenantId: string, cursor: string | undefined, limit: number): Promise<ActivityPageDto> {
    const take = Math.min(Math.max(limit, 1), 100);
    const where: Record<string, unknown> = { tenantId };
    if (cursor) {
      const { id, createdAt } = decodeCursor(cursor);
      where.OR = [
        { createdAt: { lt: createdAt } },
        { createdAt, id: { lt: id } },
      ];
    }
    const rows = await this.prisma.client.eventLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      select: { id: true, eventType: true, actorId: true, agentId: true, createdAt: true },
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const items = await this.mapEventsToActivity(page);
    const nextCursor = hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null;
    return { items, nextCursor };
  }

  async getOverview(tenantId: string): Promise<DashboardOverviewDto> {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Run aggregations in parallel
    const [
      totalToolCalls,
      resumeStateCalls,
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
      // Total tool calls in last 30 days
      this.prisma.client.eventLog.count({
        where: {
          tenantId,
          eventType: { startsWith: 'tool_call.' },
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      // Resume state calls in last 30 days
      this.prisma.client.eventLog.count({
        where: {
          tenantId,
          eventType: 'tool_call.brain.resume_state',
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      // Open commitments
      this.prisma.client.commitment.count({
        where: { tenantId, status: 'open' },
      }),
      // Stale facts: valid_until approaching (not already expired/archived) or low confidence
      this.prisma.client.fact.count({
        where: {
          tenantId,
          OR: [
            { validUntil: { gt: new Date(), lt: sevenDaysFromNow } },
            { validUntil: null, confidence: { lt: 0.5 } },
          ],
        },
      }),
      // Error events (limit 10)
      this.prisma.client.eventLog.findMany({
        where: {
          tenantId,
          eventType: { startsWith: 'error.' },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, eventType: true, payloadJson: true, createdAt: true },
      }),
      // Failed projection jobs (limit 5)
      this.prisma.client.projectionJob.findMany({
        where: { tenantId, status: 'failed' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, lastError: true, createdAt: true },
      }),
      // Recent activity — first page (+1 to know if there's more)
      this.prisma.client.eventLog.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: ACTIVITY_PAGE_SIZE + 1,
        select: { id: true, eventType: true, actorId: true, agentId: true, createdAt: true },
      }),
      // Active skills count — one per top-level skill folder, not per file
      // inside it (a skill is a folder; its SKILL.md + reference docs +
      // scripts are all artifacts under that folder).
      this.prisma.client.knowledgeFolder.count({
        where: { tenantId, folderKind: 'skills', parentId: null },
      }),
      // Distinct actors this week (proxy for sessions)
      this.prisma.client.eventLog.findMany({
        where: { tenantId, createdAt: { gte: sevenDaysAgo }, actorId: { not: null } },
        distinct: ['actorId'],
        select: { actorId: true },
      }),
      // Team member count
      this.prisma.client.userTenantMembership.count({
        where: { tenantId },
      }),
      // Has at least one MCP-connected agent (any active OAuth refresh token).
      this.prisma.client.refreshToken.count({
        where: { tenantId, revokedAt: null, oauthClientId: { not: null } },
      }),
      // Has knowledge (any fact)
      this.prisma.client.fact.count({ where: { tenantId } }),
      // Has first event
      this.prisma.client.eventLog.count({ where: { tenantId } }),
    ]);

    const resumeCallRate = totalToolCalls > 0 ? resumeStateCalls / totalToolCalls : 0;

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
        type: 'projection_job.failed',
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
      quickActions.push({ label: 'Open handoffs', count: openCommitments, href: '/knowledge?filter=handoffs' });
    }
    if (failedJobs.length > 0) {
      quickActions.push({ label: 'Failed projections', count: failedJobs.length, href: '/knowledge?filter=errors' });
    }

    return {
      continuityHealth: {
        resumeCallRate: Math.round(resumeCallRate * 1000) / 1000,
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
