import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodError } from "zod";

// Paths whose error shape is dictated by an external spec (OAuth 2.1
// uses RFC 6749 §5.2: { error, error_description }) and must not be wrapped.
const RAW_ERROR_PATHS: readonly string[] = [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/authorize',
  '/oauth/consent',
];

function isRawErrorPath(path: string): boolean {
  return RAW_ERROR_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    const useRawShape = isRawErrorPath(request.path);

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const objBody = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
      const message = typeof body === "string"
        ? body
        : objBody?.message ?? exception.message;

      if (useRawShape) {
        if (objBody && typeof objBody.error === 'string') {
          response.status(status).json(objBody);
          return;
        }
        response.status(status).json({
          error: 'server_error',
          error_description: Array.isArray(message) ? message.join(', ') : String(message),
        });
        return;
      }

      response.status(status).json({
        status,
        message: Array.isArray(message) ? message.join(', ') : String(message),
        data: null,
        error: typeof body === "object" ? (body as Record<string, unknown>) : { code: exception.name },
      });
      return;
    }

    if (exception && typeof exception === 'object' && (exception as { code?: string }).code === 'EBADCSRFTOKEN') {
      const status = typeof (exception as { status?: number }).status === 'number' ? (exception as { status: number }).status : 403;
      response.status(status).json({
        status,
        message: 'Invalid CSRF token',
        data: null,
        error: { code: 'EBADCSRFTOKEN' },
      });
      return;
    }

    if (exception instanceof ZodError) {
      const message = exception.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
      if (useRawShape) {
        response.status(422).json({ error: 'invalid_request', error_description: message });
        return;
      }
      response.status(422).json({
        status: 422,
        message,
        data: null,
        error: { code: 'VALIDATION_ERROR', issues: exception.errors },
      });
      return;
    }

    const isProduction = process.env.NODE_ENV === "production";
    const message = isProduction ? "Internal server error" : (exception as Error)?.message ?? "Unknown error";

    this.logger.error(exception);

    if (useRawShape) {
      response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        error: 'server_error',
        error_description: message,
      });
      return;
    }

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      status: 500,
      message,
      data: null,
      error: { code: 'INTERNAL_ERROR' },
    });
  }
}
