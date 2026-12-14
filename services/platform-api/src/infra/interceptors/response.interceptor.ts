import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { map, Observable } from 'rxjs';

// Paths whose response shape is dictated by an external spec (OAuth 2.1
// / RFC 7591 / 8414 / 7009) and must not be wrapped.
const RAW_RESPONSE_PATHS: readonly string[] = [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/authorize',
  '/oauth/consent',
];

function isRawResponsePath(path: string): boolean {
  return RAW_RESPONSE_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const ctx = context.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    if (isRawResponsePath(request.path)) return next.handle();

    return next.handle().pipe(
      map((data) => ({
        status: response.statusCode,
        message: 'success',
        data: data ?? null,
      })),
    );
  }
}
