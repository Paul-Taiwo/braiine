import { Injectable, OnModuleInit } from '@nestjs/common';
import { settingOrLocalDefault } from '../../infra/environment.js';
import type { McpConfigDto } from './dto/mcp-config.dto.js';

const LOCAL_MCP_URL = 'http://localhost:3030/mcp';

function mcpBaseUrl(): string {
  return settingOrLocalDefault('ONE_BRAIN_MCP_URL', LOCAL_MCP_URL);
}

@Injectable()
export class ConnectService implements OnModuleInit {
  onModuleInit(): void {
    mcpBaseUrl();
  }

  async getMcpConfig(tenantId: string): Promise<McpConfigDto> {
    return {
      mcpServers: {
        'one-brain': {
          url: `${mcpBaseUrl()}?tenant=${tenantId}`,
        },
      },
    };
  }
}
