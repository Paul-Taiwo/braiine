import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../../infra/prisma/prisma.module.js';
import { ConnectorsController } from './connectors.controller.js';
import { ConnectorWebhooksController } from './webhooks.controller.js';
import { ConnectorsService } from './connectors.service.js';
import { SyncEnqueuerService } from './sync-enqueuer.service.js';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [ConnectorsController, ConnectorWebhooksController],
  providers: [ConnectorsService, SyncEnqueuerService],
  exports: [ConnectorsService],
})
export class ConnectorsModule {}
