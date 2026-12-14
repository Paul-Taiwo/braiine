import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { BillingService } from '../billing/billing.service.js';
import { ExportService } from './export/export.service.js';
import type { SettingsProfileDto, UpdateSettingsProfileDto } from './dto/settings-profile.dto.js';
import type { SettingsSubscriptionDto } from './dto/settings-subscription.dto.js';
import type { SettingsWorkspaceDto } from './dto/settings-workspace.dto.js';

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly exportService: ExportService,
  ) {}

  async getProfile(userId: string): Promise<SettingsProfileDto> {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        passwordCredential: { select: { id: true } },
        oauthAccounts: { select: { provider: true } },
      },
    });
    if (!user) throw new NotFoundException('User not found');

    const authMethods: string[] = [
      ...user.oauthAccounts.map((a) => a.provider),
      ...(user.passwordCredential ? ['password'] : []),
    ];

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      authMethods,
    };
  }

  async updateProfile(userId: string, input: UpdateSettingsProfileDto): Promise<SettingsProfileDto> {
    await this.prisma.client.user.update({
      where: { id: userId },
      data: { name: input.name },
    });
    return this.getProfile(userId);
  }

  async getOnboardingState(userId: string): Promise<Record<string, unknown>> {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { onboardingState: true },
    });
    if (!user) throw new NotFoundException('User not found');
    return (user.onboardingState as Record<string, unknown> | null) ?? {};
  }

  async updateOnboardingState(userId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = await this.getOnboardingState(userId);
    const next = { ...current, ...patch };
    await this.prisma.client.user.update({
      where: { id: userId },
      data: { onboardingState: next as Prisma.InputJsonValue },
    });
    return next;
  }

  async getSubscription(tenantId: string, userId: string): Promise<SettingsSubscriptionDto> {
    const plan = await this.billing.getPlan(tenantId, userId);
    return {
      plan: plan.plan,
      status: plan.status,
      usage: plan.usage,
      currentPeriodEnd: plan.currentPeriodEnd,
      nextBillingDate: plan.nextBillingDate,
    };
  }

  async getWorkspace(tenantId: string): Promise<SettingsWorkspaceDto> {
    const tenant = await this.prisma.client.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, plan: true, createdAt: true },
    });
    if (!tenant) throw new NotFoundException('Workspace not found');

    const memberCount = await this.prisma.client.userTenantMembership.count({
      where: { tenantId },
    });

    return {
      id: tenant.id,
      name: tenant.name ?? '',
      memberCount,
      plan: tenant.plan ?? 'free',
      createdAt: tenant.createdAt.toISOString(),
    };
  }

  async requestExport(tenantId: string, userId: string) {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { email: true, name: true },
    });
    if (!user) throw new NotFoundException('User not found');
    return this.exportService.requestExport(tenantId, userId, user.email, user.name ?? '');
  }

  async deleteAccount(userId: string, tenantId: string) {
    // Check if user is sole owner of any tenant
    const ownedTenants = await this.prisma.client.userTenantMembership.findMany({
      where: { userId, role: 'owner' },
    });
    for (const membership of ownedTenants) {
      const ownerCount = await this.prisma.client.userTenantMembership.count({
        where: { tenantId: membership.tenantId, role: 'owner' },
      });
      if (ownerCount === 1) {
        throw new ConflictException('Transfer ownership or delete your workspace before deleting your account');
      }
    }

    // Cancel subscription (best-effort)
    try {
      const subscription = await this.prisma.client.subscription.findUnique({ where: { tenantId } });
      if (subscription && subscription.status !== 'cancelled') {
        await this.prisma.client.subscription.update({
          where: { tenantId },
          data: { status: 'cancelled' },
        });
      }
    } catch (err) {
      console.error('[settings] subscription cancel failed:', (err as Error).message);
    }

    // Delete user — DB cascades handle all child rows
    await this.prisma.client.user.delete({ where: { id: userId } });

    return { ok: true, status: 'deleted' };
  }

  async listConnectedApps(userId: string) {
    const tokens = await this.prisma.client.refreshToken.findMany({
      where: { userId, oauthClientId: { not: null }, revokedAt: null },
      select: {
        oauthClientId: true,
        scopes: true,
        createdAt: true,
        oauthClient: {
          select: { id: true, name: true, logoUri: true, clientUri: true, createdAt: true, lastUsedAt: true },
        },
      },
    });

    const byClient = new Map<string, {
      clientId: string;
      name: string;
      logoUri: string | null;
      clientUri: string | null;
      scopes: string[];
      connectedAt: Date;
      lastUsedAt: Date | null;
    }>();

    for (const t of tokens) {
      if (!t.oauthClient) continue;
      const existing = byClient.get(t.oauthClient.id);
      if (existing) {
        if (t.createdAt < existing.connectedAt) existing.connectedAt = t.createdAt;
        for (const s of t.scopes) if (!existing.scopes.includes(s)) existing.scopes.push(s);
      } else {
        byClient.set(t.oauthClient.id, {
          clientId: t.oauthClient.id,
          name: t.oauthClient.name,
          logoUri: t.oauthClient.logoUri,
          clientUri: t.oauthClient.clientUri,
          scopes: [...t.scopes],
          connectedAt: t.createdAt,
          lastUsedAt: t.oauthClient.lastUsedAt,
        });
      }
    }

    return Array.from(byClient.values())
      .sort((a, b) => b.connectedAt.getTime() - a.connectedAt.getTime())
      .map((c) => ({
        ...c,
        connectedAt: c.connectedAt.toISOString(),
        lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
      }));
  }

  async revokeConnectedApp(userId: string, clientId: string) {
    const result = await this.prisma.client.refreshToken.updateMany({
      where: { userId, oauthClientId: clientId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw new NotFoundException('No active connection for this client');
    return { ok: true, revoked: result.count };
  }

  async listHookTokens(userId: string) {
    const rows = await this.prisma.client.hookToken.findMany({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        label: true,
        host: true,
        tokenPrefix: true,
        scopes: true,
        createdAt: true,
        lastUsedAt: true,
        lastUsedIp: true,
        lastUsedUa: true,
        callCount: true,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      host: r.host,
      tokenPrefix: r.tokenPrefix,
      scopes: r.scopes,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      lastUsedIp: r.lastUsedIp,
      lastUsedUa: r.lastUsedUa,
      callCount: r.callCount,
    }));
  }

  async rotateHookToken(userId: string, id: string) {
    const existing = await this.prisma.client.hookToken.findFirst({
      where: { id, userId, revokedAt: null },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('No active hook token with that id');

    const raw = `obh_${randomBytes(24).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    const prefix = raw.slice(0, 12);
    const tokenHash = createHash('sha256').update(raw).digest('hex');
    await this.prisma.client.hookToken.update({
      where: { id },
      data: { tokenPrefix: prefix, tokenHash },
    });
    return { hookToken: raw, hookTokenPrefix: prefix };
  }

  async revokeHookToken(userId: string, id: string) {
    const result = await this.prisma.client.hookToken.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw new NotFoundException('No active hook token with that id');
    return { ok: true };
  }
}
