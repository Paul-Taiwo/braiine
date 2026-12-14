import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @ApiProperty({ description: 'Token from the reset email' })
  @IsString()
  token!: string;

  @ApiProperty({ example: 'NewPass2@', minLength: 8 })
  @IsString()
  @MinLength(8)
  newPassword!: string;
}
