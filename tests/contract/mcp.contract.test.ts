import { beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleToolCall } from "../../services/mcp-server/src/index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://one_brain:one_brain@localhost:55432/one_brain"
    }
  });
});

describe("MCP contract scaffold", () => {
  it("matches v1 minimal shape", async () => {
    const response = await handleToolCall(
      {
        tool: "brain.context_packet",
        input: {
          tenantId: "tenant-x",
          actorId: "actor-y",
          task: "summarize opportunities",
          scope: { channels: ["notion", "slack"] },
          budget: { maxTokens: 1500, mode: "balanced" }
        }
      },
      {
        claims: {
          sub: "actor-y",
          tenant_id: "tenant-x",
          roles: ["member"],
          scopes: ["brain.read", "brain.write"],
          exp: Math.floor(Date.now() / 1000) + 3600,
          iat: Math.floor(Date.now() / 1000),
          jti: "contract-test"
        }
      }
    );

    expect(response).toMatchObject({
      packetId: expect.any(String),
      summary: expect.any(String),
      facts: expect.any(Array),
      decisions: expect.any(Array),
      tasks: expect.any(Array),
      citations: expect.any(Array),
      truncation: {
        applied: expect.any(Boolean),
        estimatedTokens: expect.any(Number),
        maxTokens: expect.any(Number),
        droppedItems: expect.any(Number)
      }
    });
  });
});
