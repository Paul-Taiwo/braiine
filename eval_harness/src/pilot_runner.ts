import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchToolCall } from "@one-brain/mcp-server";

type PilotPack = {
  id: string;
  name: string;
  tenantId: string;
  actorId: string;
  defaultTask: string;
  scope: { channels: string[] };
  budget: { maxTokens: number; mode: "balanced" | "cheap" | "rich" };
};

export async function runPilotDemoFlow(): Promise<Array<{ id: string; ok: boolean; packetId: string }>> {
  const root = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const pilotsDir = path.join(root, "pilots");
  const files = (await fs.readdir(pilotsDir)).filter((entry) => entry.endsWith(".json")).sort();

  const results: Array<{ id: string; ok: boolean; packetId: string }> = [];
  for (const file of files) {
    const pack = JSON.parse(await fs.readFile(path.join(pilotsDir, file), "utf8")) as PilotPack;
    const now = Math.floor(Date.now() / 1000);
    const response = await dispatchToolCall(
      {
        tool: "brain_context_packet",
        input: {
          tenantId: pack.tenantId,
          actorId: pack.actorId,
          task: pack.defaultTask,
          scope: pack.scope,
          budget: pack.budget
        }
      },
      undefined,
      {
        claims: {
          sub: pack.actorId,
          tenant_id: pack.tenantId,
          personal_tenant_id: pack.tenantId,
          roles: ["member"],
          scopes: ["brain.read", "brain.write"],
          exp: now + 3600,
          iat: now,
          jti: `pilot-${pack.id}`
        }
      }
    );

    const output = response.output as { packetId: string };
    results.push({ id: pack.id, ok: true, packetId: output.packetId });
  }

  return results;
}
