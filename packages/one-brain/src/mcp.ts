import { ensureReady } from "./database.js";
import { applyEnv, watchConfig } from "./env.js";
import { logError } from "./error-log.js";
import { readConfig, type LocalConfig } from "./home.js";

const CAPTURE_OFF_MESSAGE = "Auto-capture is off: the local server did not start.";

export async function startServerOrCarryOn(config: LocalConfig, launch?: (config: LocalConfig) => void | Promise<void>): Promise<LocalConfig> {
  try {
    const { ensureServer } = await import("./local-server.js");
    return await ensureServer(config, launch);
  } catch (error) {
    process.stderr.write(`${CAPTURE_OFF_MESSAGE}\n`);
    logError("server.log", error);
    return readConfig() ?? config;
  }
}

export async function runMcp(): Promise<void> {
  const ready = await ensureReady({ interactive: false });
  const config = await startServerOrCarryOn(ready);
  applyEnv(config, true);
  watchConfig(true);
  await (await import("./server.js")).startStdioServer();
}
