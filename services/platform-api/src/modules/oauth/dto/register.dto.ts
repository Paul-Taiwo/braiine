import { ApiProperty } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class RegisterClientDto {
  @ApiProperty({ example: 'Claude Desktop' })
  @IsString()
  @MaxLength(120)
  client_name!: string;

  @ApiProperty({ example: ['https://claude.ai/api/mcp/auth_callback'] })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  redirect_uris!: string[];

  @ApiProperty({ example: 'brain.read brain.write', required: false })
  @IsOptional()
  @IsString()
  scope?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  software_id?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  software_version?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  logo_uri?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  client_uri?: string;

  // Accepted but unused — we issue no secrets and support only the auth code grant.
  @IsOptional()
  token_endpoint_auth_method?: string;

  @IsOptional()
  grant_types?: string[];

  @IsOptional()
  response_types?: string[];
}
