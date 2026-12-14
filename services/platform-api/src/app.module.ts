import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { HttpLoggerMiddleware } from './infra/middleware/http-logger.middleware.js';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { HealthModule } from './modules/health/health.module.js';
import { PrismaModule } from './infra/prisma/prisma.module.js';
import { RedisModule } from './infra/redis/redis.module.js';
import { ContentCacheModule } from './infra/content-cache/content-cache.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { DashboardModule } from './modules/dashboard/dashboard.module.js';
import { ConnectModule } from './modules/connect/connect.module.js';
import { SettingsModule } from './modules/settings/settings.module.js';
import { KnowledgeModule } from './modules/knowledge/knowledge.module.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { TenantsModule } from './modules/tenants/tenants.module.js';
import { OAuthModule } from './modules/oauth/oauth.module.js';
import { ConnectorsModule } from './modules/connectors/connectors.module.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    ContentCacheModule,
    ThrottlerModule.forRoot([
      { name: 'default', ttl: 60000, limit: 100 },
      { name: 'auth', ttl: 60000, limit: 10 },
      { name: 'key-creation', ttl: 60000, limit: 5 },
    ]),
    HealthModule,
    AuthModule,
    DashboardModule,
    ConnectModule,
    SettingsModule,
    KnowledgeModule,
    BillingModule,
    TenantsModule,
    OAuthModule,
    ConnectorsModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpLoggerMiddleware).forRoutes('*');
  }
}
