import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString } from 'class-validator';

export type KnowledgeItemDto = {
  id: string;
  type: string;
  title: string;
  summary: string;
  content?: string;
  scope: { type: string; id: string };
  tenantOrigin?: 'personal' | 'org';
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
};

export type KnowledgeTreeScopeDto = {
  scope: string;
  scopeId: string;
  label: string;
  types: Array<{ scope: string; scopeId: string; type: string; count: number }>;
};

export type KnowledgeTreeDto = {
  scopes: KnowledgeTreeScopeDto[];
};

export type PaginatedKnowledgeResponse = {
  items: KnowledgeItemDto[];
  total: number;
  page: number;
  limit: number;
};

export class CreateKnowledgeItemDto {
  @ApiProperty({ example: 'note' })
  @IsString()
  type!: string;

  @ApiProperty({ example: 'My first note' })
  @IsString()
  title!: string;

  @ApiPropertyOptional({ example: 'Content goes here' })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({ example: 'project' })
  @IsOptional()
  @IsString()
  scopeType?: string;

  @ApiPropertyOptional({ example: 'proj_abc123' })
  @IsOptional()
  @IsString()
  scopeId?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Folder ID to place this item in', example: 'folder_abc123' })
  @IsOptional()
  @IsString()
  folderId?: string;

  @ApiPropertyOptional({ description: 'Relative path within the parent folder', example: 'references/system-prompt-design.md' })
  @IsOptional()
  @IsString()
  path?: string;
}

export class UpdateKnowledgeItemDto {
  @ApiPropertyOptional({ example: 'Updated title' })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiPropertyOptional({ example: 'Updated content' })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}
