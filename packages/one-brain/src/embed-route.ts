import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { embedTexts } from "@one-brain/embeddings";
import { logLine } from "./error-log.js";

const MAX_BODY_BYTES = 1024 * 1024;
const BEARER_PREFIX = "Bearer ";
const SERVER_LOG = "server.log";

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(body));
}

function authorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith(BEARER_PREFIX)) return false;
  const given = Buffer.from(header.slice(BEARER_PREFIX.length));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function isTextList(value: unknown): value is { texts: string[] } {
  return typeof value === "object" && value !== null && "texts" in value && Array.isArray(value.texts)
    && value.texts.every((text) => typeof text === "string");
}

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

function parseTexts(body: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return isTextList(parsed) ? parsed.texts : null;
  } catch {
    return null;
  }
}

export async function handleEmbed(request: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
  if (request.method !== "POST") return send(response, 405, { error: "method not allowed" });
  if (!authorized(request.headers.authorization, token)) return send(response, 401, { error: "unauthorized" });
  const body = await readBody(request);
  if (body === null) return send(response, 413, { error: "body too large" });
  const texts = parseTexts(body);
  if (!texts) return send(response, 400, { error: "expected { texts: string[] }" });
  try {
    send(response, 200, { vectors: await embedTexts(texts) });
  } catch (error) {
    logLine(SERVER_LOG, `embed failed: ${error instanceof Error ? error.message : String(error)}`);
    send(response, 500, { error: "embedding failed" });
  }
}
