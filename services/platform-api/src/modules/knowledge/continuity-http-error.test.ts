import { describe, expect, it } from 'vitest';
import { ContinuityWriteError } from '@one-brain/continuity-writes';
import { throwContinuityHttpError } from './continuity-http-error.js';

describe('continuity HTTP errors', () => {
  it.each([
    ['RETRY_EXHAUSTED', 503], ['TEMPORARY_UNAVAILABLE', 503],
    ['FACT_LINK_SCOPE_CONFLICT', 409], ['CONNECTOR_OWNERSHIP_CONFLICT', 409],
    ['INVALID_OPERATION', 400], ['UNAUTHORIZED_SCOPE', 403],
  ] as const)('maps %s to %i and retains the code', (code, status) => {
    try {
      throwContinuityHttpError(new ContinuityWriteError(code, 'A write failed'));
      throw new Error('Expected HTTP error');
    } catch (error) {
      expect(error).toMatchObject({ status, response: { code, message: 'A write failed' } });
    }
  });

  it.each([
    ['P2028', 503, 'TEMPORARY_UNAVAILABLE'],
    ['P2002', 409, 'IDEMPOTENCY_CONFLICT'],
  ] as const)('maps database %s to a continuity response', (code, status, mappedCode) => {
    try {
      throwContinuityHttpError({ code });
      throw new Error('Expected HTTP error');
    } catch (error) {
      expect(error).toMatchObject({ status, response: { code: mappedCode } });
    }
  });
});
