import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runPilotDemoFlow } from "./pilot_runner.js";

const pilotsDir = path.resolve(fileURLToPath(new URL("../../pilots", import.meta.url)));
const pilotsExist = await fs.access(pilotsDir).then(() => true).catch(() => false);

describe.skipIf(!pilotsExist)("pilot workflow packs", () => {
  it("runs end-to-end demo flows for all pilot packs", async () => {
    const results = await runPilotDemoFlow();
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(results.every((entry) => entry.ok)).toBe(true);
    expect(results.every((entry) => entry.packetId.startsWith("pkt_"))).toBe(true);
  });
});
