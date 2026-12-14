import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';

export class AcceptInviteDto {
  @ApiProperty({ description: 'Invite token from the email' })
  @IsString()
  token!: string;

  @ApiPropertyOptional({ description: 'Password — required if creating a new account', minLength: 8 })
  @IsOptional()
  @IsString()
  @MinLength(8)
  password?: string;

  @ApiPropertyOptional({ example: 'Paul Taiwo' })
  @IsOptional()
  @IsString()
  name?: string;
}
