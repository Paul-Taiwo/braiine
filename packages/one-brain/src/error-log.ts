import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { ensureLogs, PRIVATE_FILE_MODE } from "./home.js";

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\/\/[^\s/@]*@/g, "//"],
  [/sk-[A-Za-z0-9_-]+/g, "sk-..."],
  [/[^\s@"'/]+@[^\s@"'/]+\.[A-Za-z]{2,}/g, "an email"],
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error.stack ?? error.message;
  return error.cause === undefined ? detail : `${detail}\ncaused by: ${describeError(error.cause)}`;
}

export function logLine(file: string, text: string): void {
  try {
    appendFileSync(join(ensureLogs(), file), `${new Date().toISOString()} ${redactSecrets(text)}\n`, { mode: PRIVATE_FILE_MODE });
  } catch (error) {
    process.stderr.write(`Could not write the log: ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
  }
}

export function logError(file: string, error: unknown): void {
  logLine(file, describeError(error));
}
