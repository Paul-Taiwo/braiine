import { describe, expect, it } from "vitest";
import { McpToolNameSchema } from "@one-brain/contracts";
import { defaultClaims, handleMcpRequest } from "./mcp-server.js";

describe("tools/list", () => {
  it("lists every tool the server can dispatch", async () => {
    const listed = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, defaultClaims()) as {
      tools: Array<{ name: string }>;
    };
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...McpToolNameSchema.options].sort());
  });
});
