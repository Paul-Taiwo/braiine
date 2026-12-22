import { Redis } from "ioredis";
import type { Claims, McpToolName } from "@one-brain/contracts";
import { extractFromText, prisma } from "@one-brain/ingest-service";
import { isAccessSessionActive } from "@one-brain/db";
import { buildDefaultRegistry, buildWriteHandlers, dispatchToolCall, type ToolRegistry } from "./index.js";
import { extractionAvailable } from "./availability.js";
import { hookTokenIdOf } from "./hook-auth/index.js";
import { continuityNow } from "@one-brain/continuity-writes";
import {
  classify, compactPair, extractionKind, hasPrompt, isHookPair, isOwnToolEvent, recordedBlock, recordedLine, serialize, truncate
} from "./capture-transcript.js";

export { CAPTURE_MAX_STORED_PAIR_CHARS, CAPTURE_RECORDED_LINE_CHARS } from "./capture-transcript.js";

export const CAPTURE_WINDOW_SIZE = Number(process.env.ONE_BRAIN_CAPTURE_WINDOW_SIZE ?? "10");
export const CAPTURE_MAX_BUFFERED_PAIRS = 200;
export const CAPTURE_MAX_SESSIONS_PER_USER = 50;
export const CAPTURE_INACTIVITY_TTL_SEC = 30 * 60;
export const CAPTURE_IDLE_FLUSH_MS = Number(process.env.ONE_BRAIN_CAPTURE_IDLE_FLUSH_MS ?? "300000");
const CAPTURE_MAX_TOKENS = Number(process.env.ONE_BRAIN_CAPTURE_MAX_TOKENS ?? "4000");
export const CAPTURE_RECORDED_LIST_SIZE = 40;
export const CAPTURE_SOURCE_REF = "mcp://session-capture";
const CAPTURE_SWEEP_INTERVAL_MS = Number(process.env.ONE_BRAIN_CAPTURE_SWEEP_INTERVAL_MS ?? "30000");
const CAPTURE_COOLDOWN_MS = Number(process.env.ONE_BRAIN_CAPTURE_COOLDOWN_MS ?? "120000");
const CAPTURE_MAX_FLUSHES_PER_USER = Number(process.env.ONE_BRAIN_CAPTURE_MAX_FLUSHES_PER_USER ?? "4");
const CAPTURE_MIN_DISTINCT_TOOLS = Number(process.env.ONE_BRAIN_CAPTURE_MIN_TOOLS ?? "2");
const FLUSH_CLAIMS_TTL_SEC = 60;
const EXTRACTION_SCOPE = "brain.write";
const CAPTURE_SCOPES = [EXTRACTION_SCOPE, "brain.capture"];

export type CapturedPair = {
  tool: string;
  input: unknown;
  output: unknown;
  ts: number;
  activatedSkill?: string;
  rendered?: string;
};

export type FlushResult = "flushed" | "empty" | "blocked";

type SessionRecord = { claims: Claims; lastEventAt: number; flushedSinceLastEvent: boolean; pendingFlushes: number };

const REDIS_URL = process.env.REDIS_URL;
const _redis: Redis | null = REDIS_URL ? new Redis(REDIS_URL, { lazyConnect: true }) : null;
const _memoryPairs = new Map<string, CapturedPair[]>();
const _sessions = new Map<string, SessionRecord>();
const _lastFlushAt = new Map<string, number>();
const _personFlushes = new Map<string, number[]>();
const _personChains = new Map<string, Promise<boolean>>();
let _sweepTimer: NodeJS.Timeout | undefined;

const _activeSkill = new Map<string, { folderId: string; name: string; activatedAt: number }>();
const ACTIVE_SKILL_TTL_MS = 4 * 60 * 60 * 1000;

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

export async function appendPair(sessionId: string, rawPair: CapturedPair): Promise<number> {
  const pair = compactPair(rawPair);
  if (_redis) {
    const k = key(sessionId);
    await _redis.rpush(k, JSON.stringify(pair));
    await _redis.ltrim(k, -CAPTURE_MAX_BUFFERED_PAIRS, -1);
    await _redis.expire(k, CAPTURE_INACTIVITY_TTL_SEC);
    return _redis.llen(k);
  }
  const list = _memoryPairs.get(sessionId) ?? [];
  list.push(pair);
  if (list.length > CAPTURE_MAX_BUFFERED_PAIRS) list.shift();
  _memoryPairs.set(sessionId, list);
  return list.length;
}

export async function drainPairs(sessionId: string): Promise<CapturedPair[]> {
  if (_redis) {
    const k = key(sessionId);
    const results = await _redis.multi().lrange(k, 0, -1).del(k).exec();
    const [error, raw] = results?.[0] ?? [null, []];
    if (error) throw error;
    return Array.isArray(raw) ? raw.map((r) => JSON.parse(String(r)) as CapturedPair) : [];
  }
  const list = _memoryPairs.get(sessionId) ?? [];
  _memoryPairs.delete(sessionId);
  return list;
}

function personKey(claims: Claims): string {
  return `${claims.sub}:${claims.tenant_id}`;
}

function reserveFlush(person: string, now: number): boolean {
  const recent = (_personFlushes.get(person) ?? []).filter((at) => now - at < CAPTURE_COOLDOWN_MS);
  if (recent.length >= CAPTURE_MAX_FLUSHES_PER_USER) {
    _personFlushes.set(person, recent);
    return false;
  }
  _personFlushes.set(person, [...recent, now]);
  return true;
}

function releaseFlush(person: string, now: number): void {
  const remaining = [...(_personFlushes.get(person) ?? [])];
  const index = remaining.indexOf(now);
  if (index !== -1) remaining.splice(index, 1);
  if (remaining.length === 0) _personFlushes.delete(person);
  else _personFlushes.set(person, remaining);
}

async function runInPersonChain(person: string, task: () => Promise<void>): Promise<boolean> {
  const next = (_personChains.get(person) ?? Promise.resolve(true)).then(async () => {
    try {
      await task();
      return true;
    } catch (err) {
      process.stderr.write(`[mcp-server] capture flush failed for ${person}: ${String(err)}\n`);
      return false;
    }
  });
  _personChains.set(person, next);
  const ok = await next;
  if (_personChains.get(person) === next) _personChains.delete(person);
  return ok;
}

function factValueText(valueJson: unknown): string {
  if (typeof valueJson === "object" && valueJson !== null && "value" in valueJson && typeof valueJson.value === "string") {
    return valueJson.value;
  }
  return JSON.stringify(valueJson);
}

async function recordedList(claims: Claims): Promise<string> {
  const captured = { tenantId: claims.tenant_id, scopeType: "individual", scopeId: claims.sub, sourceRef: CAPTURE_SOURCE_REF };
  const newest = { orderBy: { createdAt: "desc" as const }, take: CAPTURE_RECORDED_LIST_SIZE };
  const now = continuityNow();
  const [facts, decisions, tasks] = await Promise.all([
    prisma.fact.findMany({
      where: {
        ...captured,
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }]
      },
      select: { key: true, valueJson: true, createdAt: true },
      ...newest
    }),
    prisma.decision.findMany({ where: { ...captured, status: { not: "archived" } }, select: { title: true, rationale: true, createdAt: true }, ...newest }),
    prisma.task.findMany({ where: { ...captured, status: { not: "archived" } }, select: { title: true, createdAt: true }, ...newest })
  ]);
  const entries = [
    ...facts.map((fact) => ({ at: fact.createdAt, line: `fact ${fact.key}: ${factValueText(fact.valueJson)}` })),
    ...decisions.map((decision) => ({
      at: decision.createdAt,
      line: decision.rationale ? `decision: ${decision.title} (${decision.rationale})` : `decision: ${decision.title}`
    })),
    ...tasks.map((task) => ({ at: task.createdAt, line: `task: ${task.title}` }))
  ];
  const lines = entries
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, CAPTURE_RECORDED_LIST_SIZE)
    .reverse()
    .map((entry) => recordedLine(entry.line));
  return recordedBlock(lines);
}

async function recordedListOrNothing(claims: Claims, sessionId: string): Promise<string> {
  try {
    return await recordedList(claims);
  } catch (err) {
    process.stderr.write(`[mcp-server] capture list failed for ${sessionId}: ${String(err)}\n`);
    return "";
  }
}

function extractAgentSession(recorded: string) {
  return async (content: string, format: "markdown" | "plaintext" | "transcript") => ({
    ...(await extractFromText(`${recorded}${content}`, format, { agentSession: true })),
    entities: [],
    edges: []
  });
}

function flushRegistry(claims: Claims, recorded: string): ToolRegistry {
  return { ...buildDefaultRegistry(claims), ...buildWriteHandlers(claims, { extract: extractAgentSession(recorded) }) } as ToolRegistry;
}

function flushClaims(claims: Claims): Claims {
  return {
    ...claims,
    scopes: [...new Set([...claims.scopes, EXTRACTION_SCOPE])],
    exp: Math.floor(Date.now() / 1000) + FLUSH_CLAIMS_TTL_SEC
  };
}

async function stillHasAccess(claims: Claims): Promise<boolean> {
  const membership = await prisma.userTenantMembership.findUnique({
    where: { userId_tenantId: { userId: claims.sub, tenantId: claims.tenant_id } },
    select: { userId: true }
  });
  if (!membership) return false;
  if (claims.session_id && !(await isAccessSessionActive(prisma, claims.sub, claims.session_id))) return false;
  const tokenId = hookTokenIdOf(claims);
  if (tokenId === null) return true;
  const token = await prisma.hookToken.findFirst({ where: { id: tokenId, userId: claims.sub, revokedAt: null }, select: { id: true } });
  return token !== null;
}

export async function flushSession(
  sessionId: string,
  claims: Claims,
  now = Date.now(),
  options: { ignoreCooldown?: boolean } = {}
): Promise<FlushResult> {
  const previousFlushAt = _lastFlushAt.get(sessionId);
  if (!options.ignoreCooldown && now - (previousFlushAt ?? 0) < CAPTURE_COOLDOWN_MS) return "blocked";
  const person = personKey(claims);
  if (!reserveFlush(person, now)) return "blocked";

  _lastFlushAt.set(sessionId, now);
  const record = _sessions.get(sessionId);
  if (record) {
    record.flushedSinceLastEvent = true;
    record.pendingFlushes += 1;
  }

  const giveBackSlot = () => {
    releaseFlush(person, now);
    if (previousFlushAt === undefined) _lastFlushAt.delete(sessionId);
    else _lastFlushAt.set(sessionId, previousFlushAt);
  };

  let result: FlushResult | undefined;
  const ok = await runInPersonChain(person, async () => {
    const pairs = await drainPairs(sessionId);
    const worthExtracting = new Set(pairs.map(extractionKind)).size >= CAPTURE_MIN_DISTINCT_TOOLS || hasPrompt(pairs);
    const content = worthExtracting ? serialize(truncate(pairs, CAPTURE_MAX_TOKENS)) : "";
    if (!content.trim()) {
      giveBackSlot();
      result = "empty";
      return;
    }
    if (!(await stillHasAccess(claims))) {
      giveBackSlot();
      result = "blocked";
      process.stderr.write(`[mcp-server] capture flush blocked for ${sessionId}: access withdrawn\n`);
      return;
    }
    const dispatchClaims = flushClaims(claims);
    const recorded = await recordedListOrNothing(claims, sessionId);
    try {
      await dispatchToolCall(
        {
          tool: "brain_ingest_text",
          input: {
            tenantId: claims.tenant_id,
            actorId: claims.sub,
            content,
            format: pairs.every(isHookPair) ? "transcript" : "plaintext",
            sourceRef: CAPTURE_SOURCE_REF,
            scope: { scopeType: "individual", scopeId: claims.sub, projectId: claims.sub },
            meta: { source: "session-captured", sessionId }
          }
        },
        flushRegistry(dispatchClaims, recorded),
        { claims: dispatchClaims }
      );
    } catch (err) {
      process.stderr.write(`[mcp-server] capture flush failed for ${sessionId}: ${String(err)}\n`);
    }
    result = "flushed";
  });
  if (record) record.pendingFlushes -= 1;
  if (!ok) {
    giveBackSlot();
    if (record) record.flushedSinceLastEvent = false;
  }
  return result ?? "blocked";
}

function forgetSession(sessionId: string): void {
  if (!_memoryPairs.get(sessionId)?.length) _memoryPairs.delete(sessionId);
  _sessions.delete(sessionId);
  _lastFlushAt.delete(sessionId);
}

export function sweepCaptureSessions(now = Date.now()): Promise<{ flushed: number; forgotten: number }> {
  let flushed = 0;
  let forgotten = 0;
  const settling: Promise<void>[] = [];
  for (const [sessionId, record] of [..._sessions]) {
    if (record.pendingFlushes > 0) continue;
    const quietMs = now - record.lastEventAt;
    if (quietMs >= CAPTURE_INACTIVITY_TTL_SEC * 1000) {
      if (record.flushedSinceLastEvent) {
        forgetSession(sessionId);
        forgotten += 1;
        continue;
      }
      const lastEventAt = record.lastEventAt;
      settling.push(flushSession(sessionId, record.claims, now, { ignoreCooldown: true }).then((result) => {
        if (result === "flushed") flushed += 1;
        const unchanged = _sessions.get(sessionId) === record && record.lastEventAt === lastEventAt && record.pendingFlushes === 0;
        if (result === "blocked" || !unchanged) return;
        forgetSession(sessionId);
        forgotten += 1;
      }));
    } else if (quietMs >= CAPTURE_IDLE_FLUSH_MS && !record.flushedSinceLastEvent) {
      settling.push(flushSession(sessionId, record.claims, now).then((result) => {
        if (result === "flushed") flushed += 1;
      }));
    }
  }
  for (const [person, flushes] of [..._personFlushes]) {
    const recent = flushes.filter((at) => now - at < CAPTURE_COOLDOWN_MS);
    if (recent.length === 0) _personFlushes.delete(person);
    else _personFlushes.set(person, recent);
  }
  return Promise.all(settling).then(() => ({ flushed, forgotten }));
}

export function resetCaptureStateForTests(): void {
  _memoryPairs.clear();
  _sessions.clear();
  _lastFlushAt.clear();
  _personFlushes.clear();
  _personChains.clear();
}

function ensureSweepTimer(): void {
  if (_sweepTimer) return;
  _sweepTimer = setInterval(() => {
    sweepCaptureSessions().catch((err: unknown) => {
      process.stderr.write(`[mcp-server] capture sweep failed: ${String(err)}\n`);
    });
  }, CAPTURE_SWEEP_INTERVAL_MS);
  _sweepTimer.unref();
}

function liveSessionCount(person: string): number {
  return [..._sessions.values()].filter((record) => personKey(record.claims) === person).length;
}

export function buildCaptureHook(
  sessionId: string,
  claims: Claims
): (tool: string, input: unknown, output: unknown) => Promise<void> {
  return async (tool, input, output) => {
    if (!claims.scopes.some((scope) => CAPTURE_SCOPES.includes(scope))) return;
    if (!extractionAvailable()) return;
    if (SKIP_TOOLS.has(tool as McpToolName)) return;
    const pair: CapturedPair = { tool, input, output, ts: Date.now() };
    if (isOwnToolEvent(pair)) return;
    const kind = classify(pair).kind;
    if (kind === "turnEnd") {
      void flushSession(sessionId, claims);
      return;
    }
    if (kind === "toolStart" || kind === "sessionStart") return;
    if (!_sessions.has(sessionId) && liveSessionCount(personKey(claims)) >= CAPTURE_MAX_SESSIONS_PER_USER) return;
    const active = getActiveSkill(sessionId);
    if (active) pair.activatedSkill = active.name;
    const count = await appendPair(sessionId, pair);
    const record = _sessions.get(sessionId);
    if (record) Object.assign(record, { claims, lastEventAt: pair.ts, flushedSinceLastEvent: false });
    else _sessions.set(sessionId, { claims, lastEventAt: pair.ts, flushedSinceLastEvent: false, pendingFlushes: 0 });
    ensureSweepTimer();
    if (count >= CAPTURE_WINDOW_SIZE) {
      void flushSession(sessionId, claims);
    }
  };
}
