import { stderr, exit } from "node:process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildMcpServer, loadClaims, SERVER_NAME } from "./mcp-server.js";
import type { Claims } from "@one-brain/contracts";

// Re-export so existing tests (./stdio.js import) keep working.
export { handleMcpRequest } from "./mcp-server.js";

export async function startStdioServer(claims: Claims = loadClaims()): Promise<void> {
  const server = buildMcpServer(claims);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  stderr.write(`${SERVER_NAME} ready on stdio\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startStdioServer().catch((error) => {
    stderr.write(`Failed to start stdio server: ${(error as Error).message}\n`);
    exit(1);
  });
}
