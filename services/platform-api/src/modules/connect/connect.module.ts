import { Module } from '@nestjs/common';
import { PrismaModule } from '../../infra/prisma/prisma.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ConnectController } from './connect.controller.js';
import { ConnectService } from './connect.service.js';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [ConnectController],
  providers: [ConnectService],
})
export class ConnectModule {}
