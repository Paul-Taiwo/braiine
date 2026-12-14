import { createServer } from "node:http";
import { ZodError } from "zod";
import { AuthError, authenticate, enforceTenantBinding, requireScope } from "@one-brain/auth-middleware";
import {
  DecisionWriteSchema,
  FactWriteSchema,
  MemoryEventQuerySchema,
  MemoryEventReadSchema,
  MemoryEventWriteSchema,
  TaskWriteSchema
} from "@one-brain/contracts";
import { insertMemoryEvent, queryMemoryEvents, upsertDecision, upsertFact, upsertTask } from "./db.js";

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

function authenticateRequest(req: import("node:http").IncomingMessage, scope: string): string {
  const authed = authenticate({ headers: { authorization: req.headers.authorization } }, secret);
  requireScope(authed, scope);
  return authed.auth!.tenant_id;
}

function makeAuthForBinding(tenantId: string): import("@one-brain/auth-middleware").RequestLike {
  return {
    headers: {},
    auth: {
      tenant_id: tenantId,
      sub: "",
      roles: [],
      scopes: [],
      exp: 0,
      iat: 0,
      jti: ""
    }
  };
}

const server = createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(404).end("not found");
    return;
  }

  const url = new URL(req.url, "http://localhost");

  try {
    if (req.method === "POST" && url.pathname === "/ingest/memory-events") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = MemoryEventWriteSchema.parse(await readJson(req));
      enforceTenantBinding(makeAuthForBinding(tenantId), body.tenantId);
      const result = await insertMemoryEvent(body);
      res.writeHead(result.inserted ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/ingest/memory-events") {
      const tenantId = authenticateRequest(req, "brain.read");
      const query = MemoryEventQuerySchema.parse({
        tenantId: url.searchParams.get("tenantId"),
        eventType: url.searchParams.get("eventType") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
        before: url.searchParams.get("before") ?? undefined
      });
      enforceTenantBinding(makeAuthForBinding(tenantId), query.tenantId);
      const events = (await queryMemoryEvents(query)).map((event) => MemoryEventReadSchema.parse(event));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, events }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/facts") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = FactWriteSchema.parse(await readJson(req));
      enforceTenantBinding(makeAuthForBinding(tenantId), body.tenantId);
      await upsertFact(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/decisions") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = DecisionWriteSchema.parse(await readJson(req));
      enforceTenantBinding(makeAuthForBinding(tenantId), body.tenantId);
      await upsertDecision(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/tasks") {
      const tenantId = authenticateRequest(req, "brain.write");
      const body = TaskWriteSchema.parse(await readJson(req));
      enforceTenantBinding(makeAuthForBinding(tenantId), body.tenantId);
      await upsertTask(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id }));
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
