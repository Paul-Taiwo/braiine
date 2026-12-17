import { createHash } from "node:crypto";
import { stderr, exit } from "node:process";
import express, { type Request, type Response, type NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticate, AuthError, type RequestLike } from "@one-brain/auth-middleware";
import type { Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { isAccessSessionActive } from "@one-brain/db";
import { buildMcpServer, loadClaims, SERVER_NAME, SERVER_VERSION } from "./mcp-server.js";
import { buildCaptureHook } from "./capture.js";
import { isHookToken, verifyHookToken, toClaims as hookTokenToClaims, recordHookTokenUsage } from "./hook-auth/index.js";
import { bindHttpAccess } from "./access.js";
import { dispatchToolCall } from "./index.js";

type AuthedRequest = Request & { mcpClaims?: Claims };

const DEFAULT_PORT = 3030;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const HOOK_EVENT_NAME_KEYS = ["hook_event_name", "event_name", "event"] as const;
const DEFAULT_HOOK_EVENT_NAME = "event";

type HttpAppOptions = { hookTokenOnly?: boolean };

function getAuthServerUrl(): string {
  return process.env.OAUTH_AUTHORIZATION_SERVER ?? 'http://localhost:4010';
}

function getResourceUrl(req: Request): string {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const proto = forwardedProto ?? req.protocol;
  const host = forwardedHost ?? req.get('host');
  return `${proto}://${host}`;
}

function resolveClaims(req: Request): Claims {
  const secret = process.env.JWT_SECRET;
  if (!secret) return loadClaims();
  const reqLike: RequestLike = { headers: req.headers as Record<string, string | undefined> };
  authenticate(reqLike, secret);
  if (!reqLike.auth) throw new AuthError("No auth context", "UNAUTHORIZED_SCOPE", 401);
  return reqLike.auth;
}

async function validateHttpClaims(claims: Claims): Promise<Claims> {
  if (claims.session_id) {
    if (!(await isAccessSessionActive(prisma, claims.sub, claims.session_id))) {
      throw new AuthError("Login session was revoked", "UNAUTHORIZED_SCOPE", 401);
    }
  }
  const memberships = await prisma.userTenantMembership.findMany({
    where: { userId: claims.sub },
    select: { tenantId: true, role: true, tenant: { select: { isPersonal: true } } }
  });
  const membership = memberships.find((row) => row.tenantId === claims.tenant_id);
  if (!membership) throw new AuthError("Workspace access was revoked", "UNAUTHORIZED_SCOPE", 401);
  const personalMembership = memberships.find((row) => row.tenantId === claims.personal_tenant_id);
  return bindHttpAccess({
    ...claims,
    roles: [membership.role],
    personal_tenant_id: personalMembership?.tenant.isPersonal ? claims.personal_tenant_id : undefined
  }, memberships.map((row) => ({ tenantId: row.tenantId, role: row.role,
    isPersonal: row.tenant.isPersonal })));
}

function buildWwwAuthenticate(req: Request, errorCode?: string): string {
  const resourceMetadataUrl = `${getResourceUrl(req)}/.well-known/oauth-protected-resource`;
  const parts = [`Bearer realm="mcp"`, `resource_metadata="${resourceMetadataUrl}"`];
  if (errorCode) parts.push(`error="${errorCode}"`);
  return parts.join(', ');
}

async function authMiddleware(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;

  // Hook tokens take a separate path: opaque, DB-backed, no JWT verify.
  if (isHookToken(authHeader)) {
    try {
      const verified = await verifyHookToken(authHeader!);
      if (!verified) {
        res.setHeader('WWW-Authenticate', buildWwwAuthenticate(req, 'invalid_token'));
        res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: 'Invalid hook token' } });
        return;
      }
      req.mcpClaims = await validateHttpClaims(hookTokenToClaims(verified));
      recordHookTokenUsage(
        verified.id,
        typeof req.ip === "string" ? req.ip : undefined,
        typeof req.headers['user-agent'] === "string" ? req.headers['user-agent'] : undefined,
      );
      next();
      return;
    } catch (error) {
      res.setHeader('WWW-Authenticate', buildWwwAuthenticate(req, 'invalid_token'));
      const status = error instanceof AuthError ? error.status : 500;
      res.status(status).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: status === 401 ? 'Workspace access was revoked' : 'Hook token verification failed' } });
      return;
    }
  }

  try {
    const claims = resolveClaims(req);
    req.mcpClaims = process.env.JWT_SECRET ? await validateHttpClaims(claims) : claims;
    next();
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 401;
    const code = error instanceof AuthError ? error.code : 'UNAUTHORIZED_SCOPE';
    const message = error instanceof AuthError ? error.message : 'Unauthorized';

    res.setHeader('WWW-Authenticate', buildWwwAuthenticate(req, 'invalid_token'));
    res.status(status).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message, data: { code } }
    });
  }
}

function requireHookToken(req: Request, res: Response, next: NextFunction): void {
  if (isHookToken(req.headers.authorization)) {
    next();
    return;
  }
  res.setHeader('WWW-Authenticate', buildWwwAuthenticate(req, 'invalid_token'));
  res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Hook token required" } });
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hookEventType(event: Record<string, unknown>): string {
  const name = HOOK_EVENT_NAME_KEYS.map((key) => event[key]).find((value) => typeof value === "string" && value.length > 0);
  return `hook.${typeof name === "string" ? name.toLowerCase() : DEFAULT_HOOK_EVENT_NAME}`;
}

const MAX_CLIENT_SESSION_ID_CHARS = 128;

export function sessionKey(claims: Claims, clientId?: string): string {
  const base = `${claims.sub}:${claims.tenant_id}`;
  const echoPrefix = `${base}:`;
  const suffix = clientId?.startsWith(echoPrefix) ? clientId.slice(echoPrefix.length) : clientId === base ? "" : clientId;
  if (!suffix) return base;
  return `${base}:${suffix.length > MAX_CLIENT_SESSION_ID_CHARS ? createHash("sha256").update(suffix).digest("hex") : suffix}`;
}

function sessionHeader(req: Request): string | undefined {
  const header = req.headers["x-mcp-session-id"];
  return typeof header === "string" ? header : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hookClientId(req: Request, event: Record<string, unknown>): string | undefined {
  return nonEmptyString(event.session_id) ?? nonEmptyString(event.conversation_id) ?? sessionHeader(req);
}

export function createHttpApp(options: HttpAppOptions = {}): express.Express {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: MAX_BODY_BYTES }));

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION });
  });

  app.get("/.well-known/oauth-protected-resource", (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).json({
      resource: getResourceUrl(req),
      authorization_servers: [getAuthServerUrl()],
      bearer_methods_supported: ['header'],
      scopes_supported: ['brain.read', 'brain.write'],
      resource_documentation: 'https://github.com/Paul-Taiwo/one_brain',
    });
  });

  const mcpGuards = options.hookTokenOnly ? [requireHookToken, authMiddleware] : [authMiddleware];

  app.post("/mcp", ...mcpGuards, async (req: AuthedRequest, res) => {
    const claims = req.mcpClaims;
    if (!claims) {
      res.setHeader('WWW-Authenticate', buildWwwAuthenticate(req, 'invalid_token'));
      res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } });
      return;
    }
    const sessionId = sessionKey(claims, sessionHeader(req));
    res.setHeader('X-MCP-Session-Id', sessionId);

    const server = buildMcpServer(claims, { onToolCall: buildCaptureHook(sessionId, claims), sessionId });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    res.on("close", () => {
      transport.close().catch((error: unknown) => console.error("[mcp] transport close failed", error));
      server.close().catch((error: unknown) => console.error("[mcp] server close failed", error));
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      stderr.write(`POST /mcp unhandled: ${(error as Error).message}\n`);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: "Internal error" }
        });
      }
    }
  });

  app.post("/hook", requireHookToken, authMiddleware, async (req: AuthedRequest, res) => {
    const claims = req.mcpClaims;
    if (!claims) {
      res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } });
      return;
    }
    const event: unknown = req.body;
    if (!isJsonObject(event)) {
      res.status(400).json({ error: "Hook event must be a JSON object" });
      return;
    }
    const input = { eventType: hookEventType(event), payload: event };
    let output: unknown;
    try {
      ({ output } = await dispatchToolCall({ tool: "brain_capture_event", input }, undefined, { claims }));
    } catch (error) {
      stderr.write(`POST /hook unhandled: ${(error as Error).message}\n`);
      res.status(500).json({ error: "Internal error" });
      return;
    }
    res.status(204).end();
    buildCaptureHook(sessionKey(claims, hookClientId(req, event)), claims)("brain_capture_event", input, output).catch((error: unknown) => {
      stderr.write(`POST /hook capture buffer failed: ${(error as Error).message}\n`);
    });
  });

  app.get("/mcp", (_req, res) => {
    res.status(405).json({ error: "GET /mcp (server SSE) not supported in stateless mode" });
  });

  return app;
}

export function startHttpServer(): void {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  if (!Number.isFinite(port) || port <= 0) {
    stderr.write(`Invalid PORT: ${process.env.PORT}\n`);
    exit(1);
  }

  if (!process.env.JWT_SECRET) {
    if (process.env.MCP_DEV_MODE !== "1") {
      stderr.write(
        "FATAL: JWT_SECRET is not set. Refusing to start — the server would accept " +
          "unauthenticated requests with default read+write claims. Set JWT_SECRET, " +
          "or set MCP_DEV_MODE=1 to explicitly opt into insecure dev claims.\n"
      );
      exit(1);
    }
    stderr.write(
      "WARNING: JWT_SECRET is not set and MCP_DEV_MODE=1. Falling back to env-driven dev claims (MCP_DEFAULT_*). " +
        "Do not run this configuration in production.\n"
    );
  }

  const app = createHttpApp();
  app.listen(port, "0.0.0.0", () => {
    stderr.write(`${SERVER_NAME} ready on http://0.0.0.0:${port}\n`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startHttpServer();
}
