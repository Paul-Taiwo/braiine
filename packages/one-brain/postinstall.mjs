import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const bundle = join(root, "dist", "cli.cjs");
const installedAsDependency = root.split(sep).includes("node_modules");
const runningAsRoot = process.getuid?.() === 0;
const PREPARE_TIME_LIMIT_MS = 5 * 60 * 1000;

try {
  if (installedAsDependency && !runningAsRoot && existsSync(bundle)) {
    const result = spawnSync(process.execPath, [bundle, "prepare"], { stdio: "ignore", timeout: PREPARE_TIME_LIMIT_MS });
    if (result.status !== 0) throw new Error("the first run will finish the setup");
  }
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(`one-brain could not fetch what it needs now (${reason}). It will try again on first run.\n`);
}
process.exit(0);
