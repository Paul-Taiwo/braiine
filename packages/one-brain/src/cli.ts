import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WINDOWS_MESSAGE = "Windows is not supported yet";
const MINIMUM_NODE_MAJOR = 22;
const FIRST_RUN_MESSAGE = "Setting up. The first run downloads the database and takes about a minute.";
const STOPPED_MESSAGE = "The local server and the database are stopped.";
const CLI_LOG = "cli.log";
const HELP_LINES = [
  "one-brain          Set up if needed, start everything, then show status and how to connect an agent.",
  "one-brain mcp      Run the MCP server for an agent over standard input and output.",
  "one-brain setup    Change your email, search mode and extraction settings.",
  "one-brain status   Show what is running and how many records you have.",
  "one-brain stop     Stop the local server and the database.",
];

function say(lines: string[], stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(`${lines.join("\n")}\n`);
}

function oldNodeMessage(nodeVersion: string): string {
  return `One Brain needs Node ${MINIMUM_NODE_MAJOR} or newer, and this computer has Node ${nodeVersion}. Get Node ${MINIMUM_NODE_MAJOR} from https://nodejs.org and run this again.`;
}

async function sayIfFirstRun(): Promise<void> {
  const { paths } = await import("./home.js");
  if (!existsSync(paths.pg0Bin())) say([FIRST_RUN_MESSAGE]);
}

async function serveLocal(): Promise<number> {
  const { NO_SETUP_MESSAGE, readConfig } = await import("./home.js");
  const config = readConfig();
  if (!config) {
    say([NO_SETUP_MESSAGE], process.stderr);
    return 1;
  }
  const { serve } = await import("./local-server.js");
  await serve(config);
  return 0;
}

async function stopLocal(): Promise<number> {
  const { stopServer } = await import("./local-server.js");
  const { pg0Running, stopPg0 } = await import("./pg0.js");
  let failure: unknown = null;
  try {
    await stopServer();
  } catch (error) {
    failure = error;
  }
  if (await pg0Running()) await stopPg0();
  if (failure !== null) throw failure;
  say([STOPPED_MESSAGE]);
  return 0;
}

async function showStatus(): Promise<number> {
  const { statusLines } = await import("./status.js");
  say(await statusLines());
  return 0;
}

async function startAndShow(): Promise<number> {
  const { ensureReady } = await import("./database.js");
  const { ensureServer } = await import("./local-server.js");
  const { connectLines } = await import("./setup.js");
  await sayIfFirstRun();
  const config = await ensureReady({ interactive: Boolean(process.stdin.isTTY) });
  await ensureServer(config);
  await showStatus();
  say(connectLines());
  return 0;
}

export async function main(argv: string[], platform: NodeJS.Platform, nodeVersion: string): Promise<number> {
  if (platform === "win32") {
    say([WINDOWS_MESSAGE], process.stderr);
    return 1;
  }
  if (Number(nodeVersion.split(".")[0]) < MINIMUM_NODE_MAJOR) {
    say([oldNodeMessage(nodeVersion)], process.stderr);
    return 1;
  }
  if (argv.includes("--version")) {
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string };
    say([manifest.version]);
    return 0;
  }
  switch (argv[0]) {
    case undefined:
      return startAndShow();
    case "mcp":
      await (await import("./mcp.js")).runMcp();
      return 0;
    case "serve":
      return serveLocal();
    case "prepare": {
      const { withLock } = await import("./home.js");
      const { ensurePg0 } = await import("./pg0.js");
      const { ensurePrismaRuntime } = await import("./runtime.js");
      await withLock(async () => {
        await ensurePg0();
        await ensurePrismaRuntime();
      });
      return 0;
    }
    case "setup":
      await sayIfFirstRun();
      await (await import("./setup.js")).runSetup({ interactive: Boolean(process.stdin.isTTY) });
      return 0;
    case "status":
      return showStatus();
    case "stop":
      return stopLocal();
    case "help":
    case "--help":
    case "-h":
      say(HELP_LINES);
      return 0;
    default:
      say(HELP_LINES, process.stderr);
      return 1;
  }
}

async function fail(error: unknown): Promise<never> {
  const { logError, redactSecrets } = await import("./error-log.js");
  const { HomeRefusedError } = await import("./home.js");
  say([redactSecrets(error instanceof Error ? error.message : String(error))], process.stderr);
  if (!(error instanceof HomeRefusedError)) logError(CLI_LOG, error);
  return process.exit(1);
}

if (require.main === module) {
  main(process.argv.slice(2), process.platform, process.versions.node).then((code) => {
    if (code !== 0) process.exit(code);
  }, fail);
}
