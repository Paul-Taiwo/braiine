import { BadRequestException, ConflictException, ForbiddenException,
  ServiceUnavailableException } from '@nestjs/common';
import { ContinuityWriteError } from '@one-brain/continuity-writes';

export function throwContinuityHttpError(error: unknown): never {
  const databaseCode = (error as { code?: unknown } | null)?.code;
  if (databaseCode === 'P2028') {
    throw new ServiceUnavailableException({ code: 'TEMPORARY_UNAVAILABLE',
      message: 'The write timed out. Retry with the same operationId.' });
  }
  if (databaseCode === 'P2002') {
    throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT',
      message: 'The operation conflicts with an existing record.' });
  }
  if (!(error instanceof ContinuityWriteError)) throw error;
  const body = { code: error.code, message: error.message };
  if (error.code === 'UNAUTHORIZED_SCOPE') throw new ForbiddenException(body);
  if (error.code === 'INVALID_SCOPE' || error.code === 'INVALID_OPERATION') {
    throw new BadRequestException(body);
  }
  if (error.code === 'VERSION_CONFLICT' || error.code === 'STALE_PREPARE'
    || error.code === 'IDEMPOTENCY_CONFLICT' || error.code === 'STALE_FACT_WRITE'
    || error.code === 'FACT_LINK_SCOPE_CONFLICT' || error.code === 'CONNECTOR_OWNERSHIP_CONFLICT') {
    throw new ConflictException(body);
  }
  if (error.code === 'RETRY_EXHAUSTED' || error.code === 'TEMPORARY_UNAVAILABLE') {
    throw new ServiceUnavailableException(body);
  }
  throw error;
}
