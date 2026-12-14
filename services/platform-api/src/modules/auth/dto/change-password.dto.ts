import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class ChangePasswordDto {
  @ApiProperty({ example: 'OldPass1!' })
  @IsString()
  currentPassword!: string;

  @ApiProperty({ example: 'NewPass2@', minLength: 8 })
  @IsString()
  @MinLength(8)
  newPassword!: string;
}
