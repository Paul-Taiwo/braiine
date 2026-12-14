import { Body, Controller, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { getAdapter } from '@one-brain/connectors';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { SyncEnqueuerService } from './sync-enqueuer.service.js';

@ApiTags('connectors')
@Controller('connectors/webhooks')
export class ConnectorWebhooksController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncEnqueuer: SyncEnqueuerService,
  ) {}

  @ApiOperation({
    summary: 'Source webhook receiver',
    description: 'Signature-authenticated (no session). Enqueues scoped syncs for affected roots.',
  })
  @Post(':kind')
  async handle(
    @Param('kind') kind: string,
    @Body() body: Record<string, unknown>,
    @Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> },
  ) {
    // Setup-only POST; the token doubles as the signing secret, so log it only during CONNECTOR_WEBHOOK_SETUP.
    if (typeof body?.verification_token === 'string') {
      if (process.env.CONNECTOR_WEBHOOK_SETUP === 'true') {
        console.log(`[connectors] ${kind} verification_token received: ${body.verification_token}`);
      } else {
        console.log(
          `[connectors] ${kind} verification_token received but not logged — set CONNECTOR_WEBHOOK_SETUP=true and recreate the subscription to capture it`,
        );
      }
      return { ok: true };
    }

    const adapter = getAdapter(kind);
    const rawBody = req.rawBody?.toString('utf8') ?? JSON.stringify(body);
    if (!adapter.verifyWebhook(req.headers, rawBody)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    for (const event of adapter.parseWebhookEvents(body)) {
      const connections = await this.prisma.client.connection.findMany({
        where: { kind, externalWorkspaceId: event.externalWorkspaceId, status: 'active' },
        select: { id: true, tenantId: true },
      });
      for (const connection of connections) {
        const documents = await this.prisma.client.syncedDocument.findMany({
          where: {
            tenantId: connection.tenantId,
            externalId: event.entityExternalId,
            deletedAt: null,
            syncRoot: { connectionId: connection.id, deletedAt: null },
          },
          select: { syncRootId: true },
        });
        const roots = await this.prisma.client.syncRoot.findMany({
          where: { connectionId: connection.id, externalId: event.entityExternalId, deletedAt: null },
          select: { id: true },
        });
        const targets = new Set([...documents.map((d) => d.syncRootId), ...roots.map((r) => r.id)]);
        if (targets.size === 0) {
          // Unknown entity: fan out to the connection's roots (capped; queue dedupes).
          const all = await this.prisma.client.syncRoot.findMany({
            where: { connectionId: connection.id, deletedAt: null },
            select: { id: true },
          });
          for (const root of all) targets.add(root.id);
        }
        for (const rootId of targets) {
          await this.syncEnqueuer.enqueueSyncRoot(rootId, 'webhook');
        }
      }
    }
    return { ok: true };
  }
}
