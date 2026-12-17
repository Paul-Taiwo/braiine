import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { applyEnv } from "./env.js";
import { NO_SETUP_MESSAGE, readConfig, SEARCH_MODE_LABELS, type LocalConfig } from "./home.js";
import { serverRunning } from "./local-server.js";
import { pg0Running } from "./pg0.js";

const CURL_MISSING_MESSAGE = "curl is missing, so auto-capture cannot run";
const ARCHIVED = "archived";

function onPath(program: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((directory) => {
    try {
      const candidate = join(directory, program);
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

async function countLines(config: LocalConfig): Promise<string[]> {
  applyEnv(config);
  const { prisma } = await import("@one-brain/db");
  try {
    const { tenantId } = config;
    const notArchived = { tenantId, status: { not: ARCHIVED } };
    const [facts, decisions, tasks] = await Promise.all([
      prisma.fact.count({ where: { tenantId, archivedAt: null } }),
      prisma.decision.count({ where: notArchived }),
      prisma.task.count({ where: notArchived }),
    ]);
    return [`Facts: ${facts}`, `Decisions: ${decisions}`, `Tasks: ${tasks}`];
  } finally {
    await prisma.$disconnect();
  }
}

export async function statusLines(): Promise<string[]> {
  const config = readConfig();
  if (!config) return [NO_SETUP_MESSAGE];
  const [databaseUp, serverUp] = await Promise.all([pg0Running(), serverRunning(config.server.port)]);
  const lines = [
    `The database is ${databaseUp ? "running" : "stopped"}.`,
    `The local server is ${serverUp ? "running" : "stopped"}.`,
    `Search: ${SEARCH_MODE_LABELS[config.search.mode]}`,
    `Extraction: ${config.extraction ? "on" : "off"}`,
  ];
  if (databaseUp) lines.push(...(await countLines(config)));
  if (!onPath("curl")) lines.push(CURL_MISSING_MESSAGE);
  return lines;
}
