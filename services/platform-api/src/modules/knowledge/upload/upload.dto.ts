import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UploadOptionsDto {
  @ApiPropertyOptional({ description: 'Custom name for the artifact (defaults to filename)' })
  @IsOptional()
  @IsString()
  artifactName?: string;

  @ApiPropertyOptional({ description: 'Scope type: individual or org', default: 'individual' })
  @IsOptional()
  @IsString()
  scopeType?: string;

  @ApiPropertyOptional({ description: 'Scope ID (defaults to user ID)' })
  @IsOptional()
  @IsString()
  scopeId?: string;

  @ApiPropertyOptional({ description: 'Visibility: private, project, or org', default: 'private' })
  @IsOptional()
  @IsString()
  visibility?: string;

  @ApiPropertyOptional({ description: 'Run LLM extraction to auto-create facts/decisions/tasks', default: false })
  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => value === 'true' || value === true)
  runLlmExtraction?: boolean;

  @ApiPropertyOptional({ description: 'Folder ID to place the uploaded artifact in' })
  @IsOptional()
  @IsString()
  folderId?: string;

  @ApiPropertyOptional({ description: 'Relative path within the parent folder (e.g. "references/system-prompt-design.md")' })
  @IsOptional()
  @IsString()
  path?: string;
}

export type UploadResponseDto = {
  uploadId: string;
  status: string;
};

export type UploadStatusDto = {
  id: string;
  status: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  artifactId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
};
