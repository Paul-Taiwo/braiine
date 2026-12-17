import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { handleMcpRequest } from "./stdio.js";
import { buildMcpServer, loadClaims } from "./mcp-server.js";
import { ensureTestMembership } from "./test-membership.js";

const claims = {
  sub: "a1",
  tenant_id: "t1",
  personal_tenant_id: "t1",
  roles: ["member"],
  scopes: ["brain.read", "brain.write"],
  exp: Math.floor(Date.now() / 1000) + 3600,
  iat: Math.floor(Date.now() / 1000),
  jti: "jti-mcp-stdio-test"
};

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });
}, 30_000);

describe("mcp stdio handler", () => {
  it("supports initialize and tools/list", async () => {
    const init = (await handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      claims
    )) as { protocolVersion: string; capabilities: { tools: object } };

    expect(init.protocolVersion).toBe("2025-11-25");
    expect(init.capabilities).toHaveProperty("tools");

    const tools = (await handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      claims
    )) as { tools: Array<{ name: string }> };

    expect(tools.tools.length).toBeGreaterThan(0);
    expect(tools.tools.some((tool) => tool.name === "brain_search")).toBe(true);
    expect(tools.tools.some((tool) => tool.name === "brain_decision_history")).toBe(true);
  });

  it("calls a tool through tools/call", async () => {
    const result = (await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "brain_context_packet",
          arguments: {
            tenantId: "t1",
            actorId: "a1",
            task: "mcp stdio local test",
            scope: { projectId: "proj-stdio-test", channels: [] },
            budget: { maxTokens: 1200, mode: "balanced" }
          }
        }
      },
      claims
    )) as { isError: boolean; structuredContent: { packetId: string } };

    expect(result.isError).toBe(false);
    expect(result.structuredContent.packetId).toContain("pkt_");
  });
});

describe("mcp stdio server lifetime", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...savedEnv };
  });

  it("still accepts a call more than an hour after it started", async () => {
    process.env.ONE_BRAIN_MCP_SUB = "stdio-lifetime-user";
    process.env.ONE_BRAIN_MCP_TENANT_ID = "stdio-lifetime-tenant";
    await ensureTestMembership(loadClaims());

    const server = buildMcpServer(loadClaims);
    const client = new Client({ name: "lifetime-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);

    const result = await client.callTool({ name: "brain_get_conventions", arguments: {} });
    await client.close();

    expect(JSON.stringify(result)).not.toContain("Token has expired");
    expect(result.isError).toBeFalsy();
  });
});
