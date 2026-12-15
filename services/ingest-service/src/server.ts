import { createServer } from "node:http";
import { ZodError } from "zod";
import { AuthError, authenticate, enforceTenantBinding, requireScope } from "@one-brain/auth-middleware";
import type { Claims } from "@one-brain/contracts";
import { isAccessSessionActive } from "@one-brain/db";
import { upsertFactForPrincipal, writeDecisionForPrincipal, writeTaskForPrincipal } from "@one-brain/continuity-writes";
import {
  DecisionWriteSchema,
  FactWriteSchema,
  MemoryEventQuerySchema,
  MemoryEventReadSchema,
  MemoryEventWriteSchema,
  TaskWriteSchema
} from "@one-brain/contracts";
import { insertMemoryEvent, prisma, queryMemoryEvents } from "./db.js";

if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET env var is required");
const secret: string = process.env.JWT_SECRET;
const MAX_BODY_BYTES = 1_048_576; // 1 MB

type JsonMap = Record<string, unknown>;

async function readJson(req: import("node:http").IncomingMessage): Promise<JsonMap> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413, code: "BODY_TOO_LARGE" });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {} as JsonMap;
  try {
    return JSON.parse(raw) as JsonMap;
  } catch {
    throw Object.assign(new Error("Invalid JSON in request body"), { status: 400, code: "INVALID_JSON" });
  }
}

async function authorizeIngestRequest(
  req: import("node:http").IncomingMessage,
  permission: "brain.read" | "brain.write",
  tenantId: string
): Promise<{ claims: Claims; role: string }> {
  const authed = authenticate({ headers: { authorization: req.headers.authorization } }, secret);
  requireScope(authed, permission);
  enforceTenantBinding(authed, tenantId);
  const claims = authed.auth!;
  if (claims.session_id) {
    if (!(await isAccessSessionActive(prisma, claims.sub, claims.session_id))) {
      throw new AuthError("Login session was revoked", "UNAUTHORIZED_SCOPE", 401);
    }
  }
  const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { id: true } });
  if (!user) throw new AuthError("Workspace access was revoked", "UNAUTHORIZED_SCOPE", 401);
  const membership = await prisma.userTenantMembership.findUnique({
    where: { userId_tenantId: { userId: claims.sub, tenantId } },
    select: { role: true }
  });
  if (!membership) throw new AuthError("Workspace access was revoked", "UNAUTHORIZED_SCOPE", 401);
  return { claims, role: membership.role };
}

function authorizeIngestWriteScope(claims: Claims, role: string, scope: { scopeType: string; scopeId: string }): void {
  if (scope.scopeType === "individual") {
    if (scope.scopeId !== claims.sub) {
      throw new AuthError("Cannot write another actor's private scope", "UNAUTHORIZED_SCOPE", 403);
    }
    return;
  }
  if (role !== "owner" && role !== "admin") {
    throw new AuthError("Org writes require owner or admin", "INSUFFICIENT_PERMISSIONS", 403);
  }
}

const server = createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(404).end("not found");
    return;
  }

  const url = new URL(req.url, "http://localhost");

  try {
    if (req.method === "POST" && url.pathname === "/ingest/memory-events") {
      const body = MemoryEventWriteSchema.parse(await readJson(req));
      const { claims, role } = await authorizeIngestRequest(req, "brain.write", body.tenantId);
      const scope = body.scope ?? { scopeType: "individual" as const, scopeId: claims.sub };
      authorizeIngestWriteScope(claims, role, scope);
      const result = await insertMemoryEvent({ ...body, actorId: claims.sub, scope });
      res.writeHead(result.inserted ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/ingest/memory-events") {
      const query = MemoryEventQuerySchema.parse({
        tenantId: url.searchParams.get("tenantId"),
        eventType: url.searchParams.get("eventType") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
        before: url.searchParams.get("before") ?? undefined
      });
      const { claims } = await authorizeIngestRequest(req, "brain.read", query.tenantId);
      const events = (await queryMemoryEvents(query, claims.sub)).map((event) => MemoryEventReadSchema.parse(event));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, events }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/facts") {
      const body = FactWriteSchema.parse(await readJson(req));
      const { claims, role } = await authorizeIngestRequest(req, "brain.write", body.tenantId);
      const scope = body.scope ?? { scopeType: "individual" as const, scopeId: claims.sub };
      authorizeIngestWriteScope(claims, role, scope);
      const result = await upsertFactForPrincipal({ ...body, storedBy: claims.sub, scope },
        { kind: "user", userId: claims.sub });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/decisions") {
      const body = DecisionWriteSchema.parse(await readJson(req));
      const { claims, role } = await authorizeIngestRequest(req, "brain.write", body.tenantId);
      const scope = body.scope ?? { scopeType: "individual" as const, scopeId: claims.sub };
      authorizeIngestWriteScope(claims, role, scope);
      const result = await writeDecisionForPrincipal({ ...body, storedBy: claims.sub, scope },
        { kind: "user", userId: claims.sub });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/tasks") {
      const body = TaskWriteSchema.parse(await readJson(req));
      const { claims, role } = await authorizeIngestRequest(req, "brain.write", body.tenantId);
      const scope = body.scope ?? { scopeType: "individual" as const, scopeId: claims.sub };
      authorizeIngestWriteScope(claims, role, scope);
      const result = await writeTaskForPrincipal({ ...body, storedBy: claims.sub, scope },
        { kind: "user", userId: claims.sub });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    res.writeHead(404).end("not found");
  } catch (error) {
    const err = error as Error & { status?: number; code?: string };
    if (error instanceof AuthError) {
      res.writeHead(error.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error.code, message: error.message }));
      return;
    }
    if (err.status === 413) {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "BODY_TOO_LARGE", message: err.message }));
      return;
    }
    if (err.status === 400 && err.code === "INVALID_JSON") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "INVALID_JSON", message: err.message }));
      return;
    }
    if (error instanceof ZodError) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "VALIDATION_ERROR", message: err.message }));
      return;
    }
    if (err.code === "UNAUTHORIZED_SCOPE") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.code, message: err.message }));
      return;
    }
    if (err.code === "VERSION_CONFLICT" || err.code === "IDEMPOTENCY_CONFLICT" || err.code === "PROJECTION_UNCERTAIN" || err.code === "FACT_LINK_SCOPE_CONFLICT" || err.code === "STALE_FACT_WRITE" || err.code === "STALE_PREPARE") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.code, message: err.message }));
      return;
    }
    console.error("[ingest] internal error", err);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "INTERNAL_ERROR", message: "internal error" }));
  }
});

if (process.env.NODE_ENV !== "test") {
  server.listen(8080, () => {
    console.log("ingest-service listening on :8080");
  });
}

export { server };
