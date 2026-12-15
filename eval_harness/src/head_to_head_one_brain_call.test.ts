import { describe, expect, it } from "vitest";
import { call, type McpSession } from "./head_to_head_one_brain.js";

describe("native MCP benchmark call", () => {
  it("names the timed-out tool in a transport error", async () => {
    const session = {
      client: { callTool: async () => { throw new Error("Request timed out"); } }
    } as unknown as McpSession;

    await expect(call(session, "brain_record_task", {}))
      .rejects.toThrow("brain_record_task: Request timed out");
  });
});
