import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ConnectorAuthError, encrypt, getAdapter, listAdapters } from '@one-brain/connectors';
import { loadConnectionCredentials } from '@one-brain/ingest-service';
import { PLAN_LIMITS, enforcementEnabled, resolveEntitlement } from '@one-brain/billing';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { SyncEnqueuerService } from './sync-enqueuer.service.js';

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET env var is required');
  return secret;
}

export interface ConnectorOAuthState {
  tenantId: string;
  userId: string;
  kind: string;
}

@Injectable()
export class ConnectorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncEnqueuer: SyncEnqueuerService,
  ) {}

  listKinds(): { kinds: string[] } {
    return { kinds: listAdapters() };
  }

  async buildAuthorizeUrl(args: ConnectorOAuthState): Promise<{ url: string }> {
    await this.assertCanMutate(args.tenantId, args.userId);
    const adapter = getAdapter(args.kind);
    const state = jwt.sign(
      { tenantId: args.tenantId, userId: args.userId, kind: args.kind },
      getJwtSecret(),
      { expiresIn: '10m' },
    );
    return { url: adapter.buildAuthUrl(state) };
  }

  verifyState(state: string): ConnectorOAuthState {
    const parsed = jwt.verify(state, getJwtSecret()) as ConnectorOAuthState;
    if (!parsed.tenantId || !parsed.userId || !parsed.kind) {
      throw new BadRequestException('Invalid connector OAuth state');
    }
    return parsed;
  }

  private async assertCanMutate(tenantId: string, userId: string): Promise<void> {
    const tenant = await this.prisma.client.tenant.findUnique({
      where: { id: tenantId },
      select: { isPersonal: true },
    });
    if (!tenant) throw new NotFoundException('Workspace not found');
    if (tenant.isPersonal) return;
    const membership = await this.prisma.client.userTenantMembership.findUnique({
      where: { userId_tenantId: { userId, tenantId } },
    });
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      throw new ForbiddenException('Only owners and admins can manage org connections');
    }
  }

  async createConnectionFromCallback(
    args: ConnectorOAuthState & { code: string; query?: Readonly<Record<string, string>> },
  ) {
    await this.assertCanMutate(args.tenantId, args.userId);
    const adapter = getAdapter(args.kind);
    const { credentials, externalWorkspaceId, externalWorkspaceName } = await adapter.exchangeCode(
      args.code,
      args.query,
    );
    const id = `conn_${randomUUID().slice(0, 12)}`;
    await this.prisma.client.connection.create({
      data: {
        id,
        tenantId: args.tenantId,
        kind: args.kind,
        credentialsEncrypted: encrypt(JSON.stringify(credentials)),
        externalWorkspaceId,
        externalWorkspaceName,
        createdBy: args.userId,
      },
    });
    return { id, kind: args.kind, externalWorkspaceName };
  }

  async listConnections(tenantId: string) {
    const connections = await this.prisma.client.connection.findMany({
      where: { tenantId, status: { not: 'disconnected' } },
      include: { syncRoots: { where: { deletedAt: null }, select: { id: true, externalId: true, title: true, lastSyncedAt: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return connections.map((c) => ({
      id: c.id,
      kind: c.kind,
      status: c.status,
      workspaceName: c.externalWorkspaceName,
      rootCount: c.syncRoots.length,
      roots: c.syncRoots,
      createdAt: c.createdAt,
    }));
  }

  async listRootCandidates(args: { tenantId: string; userId: string; connectionId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    const connection = await this.requireConnection(args.tenantId, args.connectionId);
    const adapter = getAdapter(connection.kind);
    const creds = await loadConnectionCredentials(connection.id);
    try {
      return { candidates: await adapter.listRoots(creds) };
    } catch (err) {
      if (err instanceof ConnectorAuthError) {
        await this.prisma.client.connection.update({ where: { id: connection.id }, data: { status: 'auth_error' } });
      }
      throw err;
    }
  }

  async addRoot(args: {
    tenantId: string;
    userId: string;
    connectionId: string;
    externalId: string;
    title: string;
    rootType: string;
    extractFacts?: boolean;
  }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.requireConnection(args.tenantId, args.connectionId);

    const ent = await resolveEntitlement({ tenantId: args.tenantId, userId: args.userId });
    const cap = enforcementEnabled()
      ? (ent.tier ? PLAN_LIMITS[ent.tier].sourceRoots : 0)
      : PLAN_LIMITS.trial.sourceRoots;
    const liveRoots = await this.prisma.client.syncRoot.count({
      where: { tenantId: args.tenantId, deletedAt: null },
    });
    if (liveRoots >= cap) {
      throw new BadRequestException(
        `SOURCE_LIMIT_REACHED: this workspace is at its ${cap} connected-source limit.`,
      );
    }

    const id = `root_${randomUUID().slice(0, 12)}`;
    await this.prisma.client.syncRoot.create({
      data: {
        id,
        tenantId: args.tenantId,
        connectionId: args.connectionId,
        externalId: args.externalId,
        title: args.title,
        rootType: args.rootType,
        extractFacts: args.extractFacts ?? false,
      },
    });
    await this.syncEnqueuer.enqueueSyncRoot(id, 'initial');
    return { id };
  }

  async removeRoot(args: { tenantId: string; userId: string; connectionId: string; rootId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.prisma.client.syncRoot.updateMany({
      where: { id: args.rootId, tenantId: args.tenantId, connectionId: args.connectionId },
      data: { deletedAt: new Date() },
    });
    return { ok: true };
  }

  async disconnect(args: { tenantId: string; userId: string; connectionId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    await this.prisma.client.connection.updateMany({
      where: { id: args.connectionId, tenantId: args.tenantId },
      data: { status: 'disconnected' },
    });
    // Tombstoned roots exit all sync paths; already-synced artifacts stay in the knowledge tree.
    await this.prisma.client.syncRoot.updateMany({
      where: { connectionId: args.connectionId, tenantId: args.tenantId },
      data: { deletedAt: new Date() },
    });
    return { ok: true };
  }

  async listRuns(args: { tenantId: string; connectionId: string }) {
    await this.requireConnection(args.tenantId, args.connectionId);
    return this.prisma.client.syncRun.findMany({
      where: { tenantId: args.tenantId, connectionId: args.connectionId },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
  }

  async triggerSync(args: { tenantId: string; userId: string; connectionId: string }) {
    await this.assertCanMutate(args.tenantId, args.userId);
    const roots = await this.prisma.client.syncRoot.findMany({
      where: { tenantId: args.tenantId, connectionId: args.connectionId, deletedAt: null },
      select: { id: true },
    });
    for (const root of roots) {
      await this.syncEnqueuer.enqueueSyncRoot(root.id, 'manual');
    }
    return { enqueued: roots.length };
  }

  private async requireConnection(tenantId: string, connectionId: string) {
    const connection = await this.prisma.client.connection.findFirst({
      where: { id: connectionId, tenantId },
    });
    if (!connection) throw new NotFoundException('Connection not found');
    return connection;
  }
}
