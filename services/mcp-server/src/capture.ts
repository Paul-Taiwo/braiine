import { Redis } from "ioredis";
import type { Claims, McpToolName } from "@one-brain/contracts";
import { dispatchToolCall } from "./index.js";

export const CAPTURE_WINDOW_SIZE = Number(process.env.ONE_BRAIN_CAPTURE_WINDOW_SIZE ?? "10");
const CAPTURE_MAX_TOKENS = Number(process.env.ONE_BRAIN_CAPTURE_MAX_TOKENS ?? "4000");
const CAPTURE_INACTIVITY_TTL_SEC = 30 * 60;

/**
 * Minimum gap between flushes per session. Prevents bursty agents (chains of
 * tool calls within a few seconds) from forcing the LLM extraction to run
 * once per call. Pulled from the `remember` plugin's tested defaults.
 */
const CAPTURE_COOLDOWN_MS = Number(process.env.ONE_BRAIN_CAPTURE_COOLDOWN_MS ?? "120000");

/**
 * A flush is skipped if the buffer doesn't contain at least this many
 * distinct tool kinds. A burst of identical reads isn't worth ingesting.
 */
const CAPTURE_MIN_DISTINCT_TOOLS = Number(process.env.ONE_BRAIN_CAPTURE_MIN_TOOLS ?? "2");

export type CapturedPair = {
  tool: string;
  input: unknown;
  output: unknown;
  ts: number;
  activatedSkill?: string;
};

const REDIS_URL = process.env.REDIS_URL;
const _redis: Redis | null = REDIS_URL ? new Redis(REDIS_URL, { lazyConnect: true }) : null;
const _memoryPairs = new Map<string, CapturedPair[]>();

const _activeSkill = new Map<string, { folderId: string; name: string; activatedAt: number }>();
const ACTIVE_SKILL_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * Per-session timestamp of the last successful flush. Used to enforce the
 * cooldown gate. In-memory only — losing this on restart simply means the
 * first flush after restart can fire eagerly, which is fine.
 */
const _lastFlushAt = new Map<string, number>();

export function setActiveSkill(sessionId: string, skill: { folderId: string; name: string }): void {
  _activeSkill.set(sessionId, { ...skill, activatedAt: Date.now() });
}

export function getActiveSkill(sessionId: string): { folderId: string; name: string } | undefined {
  const entry = _activeSkill.get(sessionId);
  if (!entry) return undefined;
  if (Date.now() - entry.activatedAt > ACTIVE_SKILL_TTL_MS) {
    _activeSkill.delete(sessionId);
    return undefined;
  }
  return { folderId: entry.folderId, name: entry.name };
}

const SKIP_TOOLS = new Set<McpToolName>(["brain_ingest_text"]);

function key(sessionId: string): string {
  return `mcp:capture:${sessionId}`;
}

export async function appendPair(sessionId: string, pair: CapturedPair): Promise<number> {
  if (_redis) {
    const k = key(sessionId);
    await _redis.rpush(k, JSON.stringify(pair));
    await _redis.expire(k, CAPTURE_INACTIVITY_TTL_SEC);
    return _redis.llen(k);
  }
  const list = _memoryPairs.get(sessionId) ?? [];
  list.push(pair);
  _memoryPairs.set(sessionId, list);
  return list.length;
}

export async function drainPairs(sessionId: string): Promise<CapturedPair[]> {
  if (_redis) {
    const k = key(sessionId);
    const raw = await _redis.lrange(k, 0, -1);
    if (raw.length === 0) return [];
    await _redis.del(k);
    return raw.map((r) => JSON.parse(r) as CapturedPair);
  }
  const list = _memoryPairs.get(sessionId) ?? [];
  _memoryPairs.delete(sessionId);
  return list;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function serialize(pairs: CapturedPair[]): string {
  return pairs
    .map((p) => {
      const header = p.activatedSkill ? `Tool: ${p.tool} (under skill: ${p.activatedSkill})` : `Tool: ${p.tool}`;
      return `${header}\nInput: ${JSON.stringify(p.input)}\nOutput: ${JSON.stringify(p.output)}`;
    })
    .join("\n\n---\n\n");
}

function truncate(pairs: CapturedPair[], maxTokens: number): CapturedPair[] {
  let remaining = [...pairs];
  while (remaining.length > 1 && estimateTokens(serialize(remaining)) > maxTokens) {
    remaining = remaining.slice(1);
  }
  return remaining;
}

export async function flushSession(sessionId: string, claims: Claims): Promise<void> {
  const lastFlush = _lastFlushAt.get(sessionId) ?? 0;
  if (Date.now() - lastFlush < CAPTURE_COOLDOWN_MS) {
    // Still in cooldown — leave the buffer; a later trigger will flush it.
    return;
  }

  const pairs = await drainPairs(sessionId);
  if (pairs.length === 0) return;

  const distinctTools = new Set(pairs.map((p) => p.tool)).size;
  if (distinctTools < CAPTURE_MIN_DISTINCT_TOOLS) {
    // Buffer is mostly repeats of one tool — not worth running extraction on.
    // Drop the pairs (already drained above) so we don't pile up identical
    // calls indefinitely. Real session activity will refill quickly.
    return;
  }

  const content = serialize(truncate(pairs, CAPTURE_MAX_TOKENS));
  if (!content.trim()) return;

  _lastFlushAt.set(sessionId, Date.now());

  try {
    await dispatchToolCall(
      {
        tool: "brain_ingest_text",
        input: {
          tenantId: claims.tenant_id,
          actorId: claims.sub,
          content,
          format: "plaintext",
          sourceRef: "mcp://session-capture",
          scope: { scopeType: "individual", scopeId: claims.sub, projectId: claims.sub },
          meta: { source: "session-captured", sessionId }
        }
      },
      undefined,
      { claims }
    );
  } catch (err) {
    process.stderr.write(`[mcp-server] capture flush failed for ${sessionId}: ${String(err)}\n`);
  }
}

export function buildCaptureHook(
  sessionId: string,
  claims: Claims
): (tool: string, input: unknown, output: unknown) => Promise<void> {
  return async (tool, input, output) => {
    if (SKIP_TOOLS.has(tool as McpToolName)) return;
    const active = getActiveSkill(sessionId);
    const pair: CapturedPair = { tool, input, output, ts: Date.now() };
    if (active) pair.activatedSkill = active.name;
    const count = await appendPair(sessionId, pair);
    if (count >= CAPTURE_WINDOW_SIZE) {
      void flushSession(sessionId, claims);
    }
  };
}
