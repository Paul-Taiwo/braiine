# One Brain Docs

This folder is now the single home for product, architecture, planning, and evaluation docs.

## Structure

- `architecture/` — system design, contracts, data model, target architecture
- `planning/` — PRD, implementation plans, backlog, risks
- `evaluation/` — eval harness design, thresholds, go/no-go gates
- `decisions/` — ADRs (one file per decision, dated)
- `ops/` — runbooks (recovery/replay, etc.)
- `research/` — market research, references, notes
- `brand/` — brand system + handoff
- `superpowers/specs/` — implementation design docs paired with major plans

## New Direction (V2)

One Brain is being evolved from **summary memory** into a **universal continuity layer** for:

- individuals
- teams
- businesses

Read these first:

1. `architecture/UNIVERSAL_BRAIN_V2.md`
2. `architecture/V2_PERFORMANCE_AND_SLO.md`
3. `planning/V2_IMPLEMENTATION_ROADMAP.md`

## Codebase map (current)

- `services/platform-api` — auth (OAuth + email/password + DCR), tenants, billing, settings, OAuth 2.1 authorization server for MCP clients
- `services/mcp-server` — MCP tools, auth/policy enforcement, **Streamable HTTP** + stdio transports, session capture
- `services/ingest-service` — event ingestion + projections + vector upserts
- `services/memory-core` — retrieval/timeline/search primitives
- `services/context-compiler` — context packet assembly
- `services/policy-engine` — scope/tenant policy checks
- `packages/contracts` — tool schemas + shared data contracts
- `packages/auth-middleware` — JWT validation shared between platform-api and mcp-server

## Notes

- Root-level docs were moved here for discoverability and easier evolution.
- `README.md` at repo root remains focused on setup/runtime usage.
