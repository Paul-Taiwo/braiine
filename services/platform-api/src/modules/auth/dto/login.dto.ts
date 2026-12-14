import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString } from 'class-validator';

export class LoginDto {
  @ApiProperty({ example: 'paul@example.com' })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: 'SecurePass1!' })
  @IsString()
  password!: string;

  @ApiPropertyOptional({ description: 'Preferred workspace to log into' })
  @IsOptional()
  @IsString()
  preferredTenantId?: string;
}
