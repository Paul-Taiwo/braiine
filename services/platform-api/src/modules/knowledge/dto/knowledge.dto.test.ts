import { describe, expect, it } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateKnowledgeItemDto, UpdateKnowledgeItemDto } from './knowledge.dto.js';

describe('knowledge command DTOs', () => {
  it('rejects create and update bodies without an operation ID', async () => {
    const create = plainToInstance(CreateKnowledgeItemDto, { type: 'fact', title: 'Name' });
    const update = plainToInstance(UpdateKnowledgeItemDto, { title: 'Changed' });
    expect((await validate(create)).some((error) => error.property === 'operationId')).toBe(true);
    expect((await validate(update)).some((error) => error.property === 'operationId')).toBe(true);
  });
});
