import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Controller, Get } from '@nestjs/common';

@ApiTags('health')
@Controller('health')
export class HealthController {
  @ApiOperation({ summary: 'Health check' })
  @Get()
  getHealth() {
    return {
      ok: true,
      service: 'platform-api',
      timestamp: new Date().toISOString(),
    };
  }
}
