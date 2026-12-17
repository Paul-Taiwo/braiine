import { spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureHome, ensureLogs, paths, PRIVATE_FILE_MODE } from "./home.js";

const MARKER = ".installed";
const NPM_FLAGS = ["--no-audit", "--no-fund", "--global=false"];

export const packageDir = resolve(__dirname, "..");

export function packageVersion(): string {
  return (JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version: string }).version;
}

function logFile(name: string): number {
  return openSync(join(ensureLogs(), name), "a", PRIVATE_FILE_MODE);
}

function runLogged(command: string, args: string[], cwd: string, env: Record<string, string>, log: string): Promise<void> {
  const fd = logFile(log);
  return new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", fd, fd] });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolveRun() : reject(new Error(`${command} ${args[0]} failed. See ${join(paths.logs(), log)}`)),
    );
  }).finally(() => closeSync(fd));
}

export async function runPrisma(args: string[], env: Record<string, string>): Promise<void> {
  const cli = join(paths.prismaRuntime(), "node_modules", "prisma", "build", "index.js");
  await runLogged(process.execPath, [cli, ...args], paths.prismaRuntime(), { ...env, CHECKPOINT_DISABLE: "1" }, "prisma.log");
}

export async function installRuntime(
  source: string,
  target: string,
  version: string,
  finish: () => Promise<void> = async () => undefined,
): Promise<void> {
  const marker = join(target, MARKER);
  if (existsSync(marker) && readFileSync(marker, "utf8") === version) return;
  rmSync(marker, { force: true });
  ensureHome();
  mkdirSync(target, { recursive: true });
  cpSync(source, target, { recursive: true, filter: (path) => !path.endsWith("node_modules") });
  await runLogged("npm", ["ci", "--ignore-scripts", ...NPM_FLAGS], target, {}, "install.log");
  await finish();
  writeFileSync(marker, version);
}

export async function ensurePrismaRuntime(): Promise<void> {
  const target = paths.prismaRuntime();
  await installRuntime(join(packageDir, "runtime", "prisma"), target, packageVersion(), async () => {
    cpSync(join(packageDir, "prisma", "schema.prisma"), join(target, "schema.prisma"));
    await runPrisma(["generate", "--schema", "schema.prisma"], {});
  });
}

export async function ensureEmbedRuntime(): Promise<void> {
  await installRuntime(join(packageDir, "runtime", "embed"), paths.embedRuntime(), packageVersion());
}
