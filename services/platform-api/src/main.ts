import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ResponseInterceptor } from './infra/interceptors/response.interceptor.js';
import cookieParser from "cookie-parser";
import type { Request, Response, NextFunction } from 'express';
import { AppModule } from './app.module.js';
import { csrfUtils } from './infra/csrf/csrf.js';
import { GlobalExceptionFilter } from "./infra/filters/global-exception.filter.js";
import { registerBuiltinAdapters } from '@one-brain/ingest-service';

async function bootstrap() {
  registerBuiltinAdapters();
  // rawBody is required for LemonSqueezy webhook HMAC verification — the
  // signature is computed over the exact bytes sent, not a re-serialization.
  const app = await NestFactory.create(AppModule, { rawBody: true });

  // Trust one proxy hop (the load balancer) so req.ip reflects the real client
  // rather than the client-supplied X-Forwarded-For chain.
  (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', 1);

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? 'http://localhost:3000,http://localhost:4010,http://localhost:8761')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-csrf-token'],
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: true,
    }),
  );

  app.use(cookieParser());

  // CSRF auto-enables in production; CSRF_DISABLED=true is the escape hatch.
  // Exempt paths: OAuth provider callbacks (oauth_state cookie), LemonSqueezy
  // webhooks (HMAC-signed), and the OAuth 2.1 server endpoints (PKCE +
  // redirect_uri check is the anti-CSRF guarantee per RFC 6819).
  const csrfEnabled =
    process.env.CSRF_DISABLED !== 'true' &&
    (process.env.NODE_ENV === 'production' || process.env.CSRF_ENABLED === 'true');

  if (csrfEnabled) {
    const { doubleCsrfProtection } = csrfUtils;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (
        req.path?.includes('/auth/oauth/') ||
        req.path?.includes('/billing/webhooks/') ||
        req.path?.includes('/connectors/webhooks/') ||
        req.path?.startsWith('/oauth/') ||
        req.path?.startsWith('/.well-known/')
      ) {
        return next();
      }
      // csrf-csrf is typed against Express 4; runtime contract is identical.
      return (doubleCsrfProtection as unknown as (
        r: Request,
        s: Response,
        n: NextFunction,
      ) => void)(req, res, next);
    });
  }

  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new GlobalExceptionFilter());

  // Swagger — available at /api/docs (disabled in production unless SWAGGER_ENABLED=true)
  if (process.env.NODE_ENV !== 'production' || process.env.SWAGGER_ENABLED === 'true') {
    const config = new DocumentBuilder()
      .setTitle('OneBrain Platform API')
      .setDescription('The shared context layer across your AI agents — REST API reference')
      .setVersion('1.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'access-token')
      .addTag('auth', 'Registration, login, OAuth, token refresh, password management')
      .addTag('tenants', 'Workspace membership and invites')
      .addTag('connect', 'MCP config and connection helpers')
      .addTag('knowledge', 'Knowledge items and tree')
      .addTag('dashboard', 'Workspace overview')
      .addTag('settings', 'Profile, workspace, billing and account')
      .addTag('billing', 'Plans, checkout and webhooks')
      .addTag('health', 'Health check')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
    });

    console.log(`[platform-api] Swagger UI → http://localhost:${process.env.PORT ?? 4010}/api/docs`);
  }

  const port = Number(process.env.PORT ?? '4010');
  await app.listen(port, '0.0.0.0');
  console.log(`[platform-api] listening on 0.0.0.0:${port}`);
}

bootstrap();
