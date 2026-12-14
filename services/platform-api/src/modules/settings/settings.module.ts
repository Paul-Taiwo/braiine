import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../../infra/prisma/prisma.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { EmailModule } from '../auth/email/email.module.js';
import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';
import { ExportService } from './export/export.service.js';

@Module({
  imports: [AuthModule, PrismaModule, BillingModule, EmailModule],
  controllers: [SettingsController],
  providers: [SettingsService, ExportService],
})
export class SettingsModule {}
