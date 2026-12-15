import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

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

export type KnowledgeSearchSection = 'skills' | 'docs' | 'data' | 'synced';

export type KnowledgeSearchItemDto = KnowledgeItemDto & {
  section: KnowledgeSearchSection;
  folder: { id: string; name: string } | null;
};

export type KnowledgeSearchResponse = {
  items: KnowledgeSearchItemDto[];
  hasMore: boolean;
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

  @ApiProperty({ example: '8b362c20-6924-4e3a-bdea-50ab475098c8' })
  @IsString()
  @IsNotEmpty()
  operationId!: string;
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

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;

  @ApiProperty({ example: '8b362c20-6924-4e3a-bdea-50ab475098c8' })
  @IsString()
  @IsNotEmpty()
  operationId!: string;
}

export class KnowledgeOperationDto {
  @ApiProperty({ example: '8b362c20-6924-4e3a-bdea-50ab475098c8' })
  @IsString()
  @IsNotEmpty()
  operationId!: string;
}

export class KnowledgeRevisionCommandDto extends KnowledgeOperationDto {
  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}

export class BulkDeleteItemDto {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsString()
  @IsNotEmpty()
  type!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}

export class BulkDeleteKnowledgeDto extends KnowledgeOperationDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkDeleteItemDto)
  items!: BulkDeleteItemDto[];
}

export class MoveKnowledgeItemDto extends KnowledgeRevisionCommandDto {
  @IsString()
  @IsNotEmpty()
  targetScope!: string;

  @IsString()
  @IsNotEmpty()
  targetScopeId!: string;

  @IsOptional()
  @IsString()
  sourceTenantId?: string;
}
