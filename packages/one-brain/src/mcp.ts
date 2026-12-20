import { ensureReady } from "./database.js";
import { applyEnv, watchConfig } from "./env.js";
import { logError } from "./error-log.js";
import { HomeRefusedError, readConfig, type LocalConfig } from "./home.js";

const CAPTURE_OFF_MESSAGE = "Auto-capture is off: the local server did not start.";

type Launch = (config: LocalConfig) => void | Promise<void>;

async function verifiedServer(config: LocalConfig, launch?: Launch): Promise<LocalConfig | null> {
  try {
    const { ensureServer } = await import("./local-server.js");
    return await ensureServer(config, launch);
  } catch (error) {
    process.stderr.write(`${CAPTURE_OFF_MESSAGE}\n`);
    if (error instanceof HomeRefusedError) process.stderr.write(`${error.message}\n`);
    logError("server.log", error);
    return null;
  }
}

export async function startServerOrCarryOn(config: LocalConfig, launch?: Launch): Promise<LocalConfig> {
  const verified = await verifiedServer(config, launch);
  const current = verified ?? readConfig() ?? config;
  applyEnv(current, verified !== null);
  watchConfig(verified !== null);
  return current;
}

export async function runMcp(): Promise<void> {
  await startServerOrCarryOn(await ensureReady({ interactive: false }));
  await (await import("./server.js")).startStdioServer();
}
