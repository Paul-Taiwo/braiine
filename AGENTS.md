# One Brain — Agent Context

This file is read automatically at the start of every conversation in this workspace.
It contains everything an agent needs to work on One Brain without re-discovery.

---

## What One Brain is

A **continuity operating layer for AI agents** — scoped, typed, multi-actor memory with
audit, handoff, convention enforcement, and LLM-powered ingestion. It gives agents
durable memory so work resumes seamlessly across sessions, tools, and teams.

Competitors: Mem0, Supermemory, OpenMemory. One Brain is ahead on typed memory model,
handoff protocol, multi-scope isolation, and convention cascade. None of them have
equivalents.

---

## Repository layout

```
/Users/mac/Documents/Projects/one_brain/
├── services/
│   ├── mcp-server/        ← 17 MCP tools (stdio JSON-RPC 2.0) — agent interface
│   ├── ingest-service/    ← HTTP server (:8080) + write path (facts/decisions/tasks)
│   ├── memory-core/       ← hybridRetrieve, buildStructuredHits, scoring
│   ├── context-compiler/  ← compileContextPacket, buildHandoffState
│   └── policy-engine/     ← ACL enforcement
├── packages/
│   ├── db/                ← Prisma schema + client (@one-brain/db)
│   ├── contracts/         ← Zod schemas + TypeScript types (@one-brain/contracts)
│   ├── auth-middleware/   ← JWT verify, scope/tenant enforcement (@one-brain/auth-middleware)
│   ├── embeddings/        ← OpenAI + deterministic fallback embeddings
│   └── storage/           ← S3-compatible object storage (putObject/getObject/deleteObject)
├── infra/migrations/      ← Raw SQL up/down migrations (010 = artifacts)
├── docs/
│   ├── planning/          ← Implementation plans (read these before building)
│   ├── research/          ← Competitor analysis
│   ├── architecture/      ← V2 architecture docs
│   └── decisions/         ← ADRs
└── eval_harness/          ← Release-gated eval (pnpm m3:eval)
```

---

## Companion project

**Web app:** `/Users/mac/Documents/Projects/one-brain-web`
- React/Vite, Tailwind, react-router-dom
- Marketing landing page + authenticated app shell (Dashboard, Knowledge Library,
  Connect Agents, Projects/Scopes, Audit, Settings)
- All data currently hardcoded — needs Platform API wiring

---

## Architecture: two parallel entry points

```
Browser (React)          AI Agents (Cursor/Claude)
      │                         │
      │ REST + Bearer JWT        │ MCP stdio / HTTP
      ▼                         ▼
Platform API (TO BUILD)    MCP Server (:stdio)
      │                         │
      └──────────┬──────────────┘
                 ▼
         Postgres + pgvector
```

The Platform API and MCP Server are siblings — both hit the same DB.
The web app never calls the MCP server directly.

---

## 17 MCP tools (mcp-server/src/stdio.ts)

| Tool | Purpose |
|---|---|
| `brain.context_packet` | Session-start context: facts + decisions + tasks scoped to current work |
| `brain.search` | Targeted hybrid retrieval (lexical + vector + typed recency) |
| `brain.get_timeline` | Chronological event log for a scope |
| `brain.upsert_fact` | Write a durable key/value fact |
| `brain.record_decision` | Write a decision with rationale |
| `brain.record_task` | Write a task/commitment |
| `brain.feedback` | Rate retrieval quality (1–5) |
| `brain.resume_state` | Session-start: open commitments + recent activity + conventions |
| `brain.handoff_state` | Pre-handoff: minimal complete state for next agent |
| `brain.state_diff` | Events between two state versions |
| `brain.evidence_trace` | Provenance chain for a fact or decision |
| `brain.capture_event` | Append-only event log entry |
| `brain.get_conventions` | Working norms for a scope |
| `brain.profile` | Zero-query actor profile: identity + tasks + decisions + skills |
| `brain.fact_history` | Full mutation chain for a fact key |
| `brain.ingest_text` | LLM extraction from markdown/plaintext → facts/decisions/tasks |
| `brain.artifact_list` | List brain artifacts (skills, docs, data) |
| `brain.artifact_read` | Read artifact content from S3 |
| `brain.skills_available` | List available skills for agents |

---

## Memory model

| Type | Table | Key fields |
|---|---|---|
| Fact | `facts` | `key`, `valueJson`, `confidence`, `validUntil`, `memoryTier`, `category`, `linkedFactId`, `linkKind` |
| Decision | `decisions` | `title`, `rationale`, `status` |
| Task/Commitment | `commitments` | `title`, `status`, `assigneeId`, `dueAt` |
| Convention | `conventions` | `key`, `value`, cascade: org→project→individual |
| Event | `event_logs` | append-only, `eventType`, `payload` |
| Artifact | `artifacts` | `artifactType` (skill/doc/data), `storageKey` (S3), `parsedMeta` |

**Key facts about the model:**
- `memoryTier`: `"session"` (auto-expires 24h), `"user"` (default), `"org"` (shared)
- `linkKind`: `"supersedes"` | `"extends"` | `"derives"` — rich fact graph
- `category`: free-form string for domain tagging
- `validUntil`: auto-set on superseded facts; enforced in all queries

---

## Auth

JWT-based. Shape defined in `ClaimsSchema` (`packages/contracts/src/index.ts`):
```json
{
  "sub": "<userId>",
  "tenant_id": "<tenantId>",
  "roles": ["owner"],
  "scopes": ["brain.read", "brain.write"]
}
```

Shared `JWT_SECRET` env var across all services. Auth middleware: `@one-brain/auth-middleware`.

Scope enforcement: `brain.read` for read tools, `brain.write` for write tools.
`SCOPE_REQUIRED` is a hard contract error — retrieval is blocked without a scope.

---

## What's implemented (complete)

- All 17 MCP tools — typed, validated, release-gated
- Typed recency decay (task=7d, event=14d, fact=30d, decision=60d half-life)
- Auto-conflict resolution (`conflictStrategy: "auto"` | `"always_insert"` | `"skip_if_similar"`)
- `validUntil` enforced in all fact queries
- Auto-close superseded fact's `validUntil` on upsert
- `memoryTier`, `category`, `linkKind` on FactWriteSchema
- `brain.profile` with optional inline `query` param (profile + search in one call)
- Artifact layer (M7): S3 storage, `@one-brain/storage` package, artifact MCP tools
- Skill delivery: skills in `artifacts` table exposed via `brain.profile` + `brain.skills_available`
- Release-gated eval harness: p95=87ms, 0 leaks, 100% citations, 0 scope violations

---

## What's NOT yet implemented (next priorities)

| Gap | Plan | Effort |
|---|---|---|
| **Platform API** | `docs/planning/PLATFORM_API_PLAN.md` | ~1 day |
| Outbound webhooks (N6) | EventLog → HTTP fanout to subscriber URLs | ~1 day |
| Connectors / passive ingestion (N7) | GitHub, Notion, Drive → `brain.ingest_text` | 3–5 days |
| `asOf` point-in-time queries | Filter facts by `valid_from <= asOf <= valid_until` | ~1 day |
| Multimodal ingest | PDF, image, audio → text → LLM extraction | 2–3 days |
| Graph traversal at query time | Follow `linkKind` edges in hybridRetrieve | 2–3 days |
| REST SDK | Thin HTTP client wrapping Platform API | 1–2 days |

---

## Key planning docs

Read these before building anything new:

- `docs/planning/PLATFORM_API_PLAN.md` — web BE architecture + route list + implementation steps
- `docs/planning/M7_BRAIN_ARTIFACT_PLAN.md` — artifact/skill layer (already implemented)
- `docs/planning/COMPETITOR_COPY_IMPL_TASKS.md` — T1–T6 feature tasks (all implemented)
- `docs/research/COMPETITOR_ANALYSIS_2026_03_15_v2.md` — N1–N7 gap analysis vs Mem0/Supermemory/OpenMemory
- `docs/architecture/UNIVERSAL_BRAIN_V2.md` — 5-plane architecture (Capture/Memory/Consolidation/Continuation/Governance)

---

## Dev commands

```bash
# Install
pnpm install

# Type check
pnpm typecheck

# Tests
pnpm test

# Full validation (lint + typecheck + tests + migration check + eval gates)
pnpm validate

# Run MCP server (stdio)
pnpm mcp:stdio

# Run ingest-service HTTP server
pnpm --filter @one-brain/ingest-service start

# Prisma studio
pnpm db:studio

# DB generate (after schema changes)
pnpm db:generate

# Run eval harness
pnpm m3:eval
```

---

## Environment variables

```bash
DATABASE_URL=postgresql://one_brain:one_brain@localhost:55432/one_brain
JWT_SECRET=<shared across all services>
EMBEDDING_PROVIDER=openai          # or "deterministic" for CI/offline
OPENAI_API_KEY=<key>
STORAGE_BUCKET=<s3-bucket>
STORAGE_REGION=<region>
AWS_ACCESS_KEY_ID=<key>
AWS_SECRET_ACCESS_KEY=<secret>
STORAGE_ENDPOINT=<optional-for-r2-minio>
```

---

## MCP config (for Cursor/Claude)

```json
{
  "mcpServers": {
    "one_brain": {
      "command": "pnpm",
      "args": ["-C", "/Users/mac/Documents/Projects/one_brain", "mcp:stdio"],
      "env": {
        "DATABASE_URL": "postgresql://one_brain:one_brain@localhost:55432/one_brain",
        "MCP_DEFAULT_SUB": "your-user-id",
        "MCP_DEFAULT_TENANT_ID": "your-tenant-id",
        "MCP_DEFAULT_SCOPES": "brain.read,brain.write"
      }
    }
  }
}
```

---

## Coding conventions

- TypeScript strict mode throughout
- Zod for all I/O validation — schemas live in `@one-brain/contracts`
- Prisma for all DB access — no raw SQL except in migrations and vector queries
- No inline imports — all imports at top of file
- Exhaustive switch handling for union types and enums
- Tests required for all new service functions
- Run `pnpm validate` before considering any task complete

---

## Learned User Preferences

- Never describe One Brain as a "memory product" — it is a continuity product; memory is the mechanism, continuity is the outcome
- Marketing copy must never say "One Brain loads / captures / packages / pushes" — agents pull from One Brain, One Brain is passive (MCP server)
- Primary marketing audience is businesses and individual users, not developers; technical content (MCP, JWT, API) belongs only in Docs
- The Finder/folder UX metaphor applies only to the Knowledge Base page, not the whole app
- Items a user creates under an org are scoped to that user (individual scope) by default; promotion to team/org scope is always an explicit action
- Position One Brain as "continuity" not "memory" — the brand word is continuity; copy that uses "memory storage" framing is wrong
- Pricing tiers: Free / Personal ($29/mo) / Team ($99/mo) / Business (custom); usage overage $0.20 per 1k operations
- Do not show Continuity Health sub-metrics (Context Recall %, Handoff Completeness %) until real instrumentation exists — fake numbers erode trust

## Learned Workspace Facts

- Canonical website content document: `one-brain-web/docs/WEBSITE_CONTENT_DRAFT.md` (moved from `one_brain/docs/`)
- Web app design system is dark/terminal/brutalist: `#000000` bg, `#00FF94` neon green accent, JetBrains Mono, 1px borders, no border-radius on cards, bracket-notation buttons `[ ACTION ]`
- Three typography classes only: `.t-display` (ultra-heavy uppercase, headlines), `.t-mono-sm` (mono labels/kickers), `.t-body-lg` (muted body)
- App shell: 260px fixed sidebar, standard multi-page nav — Dashboard / Knowledge Base / Projects & Scopes / Connect Agents / Audit & Traces / Settings
- Knowledge Base folder tree: Mine (individual scope, default) / Team (project scopes) / Org (read-only unless admin); sub-folders: skills / docs / data / facts / decisions / tasks / conventions
- Existing `ConnectAgents.tsx` UI (split identity form + JSON code window) is correct and should be kept as-is with minor additions only
- `one-brain-web` companion app path: `/Users/mac/Documents/Projects/one-brain-web`
