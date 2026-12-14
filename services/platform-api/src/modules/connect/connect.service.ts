import { Injectable } from '@nestjs/common';
import type { McpConfigDto } from './dto/mcp-config.dto.js';

@Injectable()
export class ConnectService {
  async getMcpConfig(tenantId: string): Promise<McpConfigDto> {
    const MCP_BASE_URL = process.env.ONE_BRAIN_MCP_URL ?? 'https://mcp.onebrain.ai/mcp';

    return {
      mcpServers: {
        'one-brain': {
          url: `${MCP_BASE_URL}?tenant=${tenantId}`,
        },
      },
    };
  }
}
