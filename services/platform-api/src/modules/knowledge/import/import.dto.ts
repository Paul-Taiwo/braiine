import { IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ImportSkillDto {
  @ApiProperty({ description: 'GitHub URL pointing at a skill folder', example: 'https://github.com/anthropics/skills/tree/main/agent-development' })
  @IsUrl({ require_protocol: true, host_whitelist: ['github.com', 'www.github.com'] })
  sourceUrl!: string;

  @ApiProperty({ description: 'Stable ID for this import attempt' })
  @IsString()
  @MaxLength(220)
  operationId!: string;

  @ApiPropertyOptional({ description: 'Override skill name (defaults to source folder name)' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Override description' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ description: 'Scope: individual or org', default: 'individual' })
  @IsOptional()
  @IsString()
  scopeType?: string;

  @ApiPropertyOptional({ description: 'Scope ID (defaults to user ID)' })
  @IsOptional()
  @IsString()
  scopeId?: string;
}

export type ImportSkillResponse = {
  folderId: string;
  fileCount: number;
  sourceCommitSha: string | null;
};
