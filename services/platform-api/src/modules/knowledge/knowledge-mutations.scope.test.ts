import { describe, expect, it } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { assertScopeAccess, createKnowledgeItem } from './knowledge-mutations.js';

describe('assertScopeAccess', () => {
  it('requires a caller operation ID before creating an item', async () => {
    await expect(createKnowledgeItem({} as PrismaService, 'tenant-x', 'user-a',
      { type: 'fact', title: 'Preference' } as never)).rejects.toBeInstanceOf(BadRequestException);
  });
  it('allows an org-scoped item for any requester', () => {
    expect(() => assertScopeAccess({ scopeType: 'org', scopeId: 'tenant-x' }, 'user-a')).not.toThrow();
  });

  it('allows an individual item for its owner', () => {
    expect(() => assertScopeAccess({ scopeType: 'individual', scopeId: 'user-a' }, 'user-a')).not.toThrow();
  });

  it('rejects an individual item for a different member', () => {
    expect(() => assertScopeAccess({ scopeType: 'individual', scopeId: 'user-a' }, 'user-b')).toThrow(NotFoundException);
  });

  it('skips the check when requester is unknown (internal/post-write reads)', () => {
    expect(() => assertScopeAccess({ scopeType: 'individual', scopeId: 'user-a' }, undefined)).not.toThrow();
  });

  it('is a no-op for a missing row', () => {
    expect(() => assertScopeAccess(null, 'user-b')).not.toThrow();
  });
});
