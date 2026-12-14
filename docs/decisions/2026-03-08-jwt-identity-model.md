# Decision: JWT is the identity carrier for MCP auth

Date: 2026-03-08
Owner: Paul / One Brain

## Decision
For One Brain MCP connection config, use only:

```json
{
  "mcpServers": {
    "one-brain": {
      "url": "https://api.onebrain.ai/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Do **not** require or recommend extra identity headers like:
- `X-Tenant-Id`
- `X-User-Id`
- `X-Agent-Id`

## Rationale
- `tenant_id` and `user_id` should come from signed JWT claims (trusted identity boundary).
- Avoid duplicate identity in request headers (less spoofing risk, cleaner UX).
- `agent_id` should be passed per-call as attribution metadata/actor id and validated server-side.

## Product Implication
- Public quickstart/docs must show Authorization-only MCP JSON.
- Server resolves tenant/user from JWT claims.
- Agent attribution remains explicit at tool-call level.
