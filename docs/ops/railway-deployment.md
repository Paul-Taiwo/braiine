# Railway deployment — `mcp-server`

The MCP server now exposes a [Streamable HTTP][spec] transport in addition
to its original stdio transport. Stdio is for local agent integration
(Claude Desktop, Cursor); HTTP is what gets deployed to Railway.

[spec]: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http

## What ships

- `POST /mcp` — JSON-RPC over HTTP. Body is a single message or a batch.
  Returns `application/json` for requests and `202 Accepted` (no body) for
  notification-only batches.
- `GET /healthz` — liveness probe used by Railway.
- `GET /mcp` — currently `405`. Add server→client SSE only when a tool
  needs to push notifications.

Auth: every request is verified with `@one-brain/auth-middleware` against
`JWT_SECRET`. If `JWT_SECRET` is unset the server falls back to env-driven
dev claims (`MCP_DEFAULT_*` / `MCP_CLAIMS_JSON`) and prints a warning at
startup. Don't deploy without `JWT_SECRET`.

## Database

The schema needs the `pgvector` extension. Railway's stock Postgres plugin
does not include it, so pick one:

1. **Neon / Supabase / external** — set `DATABASE_URL` to the external
   connection string. Easiest for a single MCP service.
2. **Sibling Railway Docker service** — deploy `pgvector/pgvector:pg16` as
   its own service in the same project and reference its connection string
   via Railway's [reference variables][refvars].

[refvars]: https://docs.railway.com/guides/variables#reference-variables

After the database is reachable, run the migrations once from any host
that has access:

```sh
DATABASE_URL=<railway-pg-url> pnpm db:migrate
```

## Deploying

1. Create a new Railway service from this repo.
2. Set **Root Directory** to `/` and **Config-as-Code** to
   `services/mcp-server/railway.toml`. Railway will pick up the Dockerfile
   automatically.
3. Set the env vars listed in `railway.toml` (`DATABASE_URL`, `JWT_SECRET`,
   plus any embedding provider keys you need).
4. Push to the tracked branch — Railway builds the Dockerfile, runs
   `pnpm start`, and probes `/healthz`.

## Smoke test

```sh
curl -sS -X POST https://<your-service>.up.railway.app/mcp \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $JWT" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq
```

## Local dev

```sh
JWT_SECRET=dev-secret pnpm --filter @one-brain/mcp-server mcp:http
# server listens on http://0.0.0.0:3030
```

Without `JWT_SECRET`, the server uses `MCP_DEFAULT_*` env vars to mint
local claims so `tools/list` and `tools/call` work without any token.
