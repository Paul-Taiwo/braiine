import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { RequestWithAuthContext } from '../../modules/auth/types/auth-request-context.js';

export const CurrentTenant = createParamDecorator((_: unknown, context: ExecutionContext) => {
  const request = context.switchToHttp().getRequest<RequestWithAuthContext>();
  return request.tenantContext ?? null;
});
