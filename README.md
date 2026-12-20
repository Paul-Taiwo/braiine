# One Brain

**A continuity operating layer for AI agents**

One Brain is a remote MCP (Model Context Protocol) server that provides durable, typed memory for AI coding agents. It enables seamless work continuity across sessions, tools, and teams through policy-governed storage, hybrid retrieval, and multi-tenant isolation.

## Why One Brain?

AI agents lose context when sessions end. One Brain solves this by giving agents persistent memory that survives restarts, enables handoffs between agents or humans, and maintains strict access control for multi-tenant deployments.

**Key capabilities:**
- **17 MCP tools** for context retrieval, fact storage, decision tracking, task management, and handoff state
- **Hybrid retrieval** combining lexical search, vector similarity (pgvector), and typed recency decay
- **Multi-tenant JWT authentication** with scope-based access control (individual/team/org)
- **LLM-powered ingestion** that extracts facts, decisions, and tasks from unstructured text
- **Release-gated evaluation harness** ensuring retrieval quality before deployment
- **Artifact storage** for skills, documents, and agent-specific data
- **Auto-capture** that records what happens in an agent session through the agent's own hooks
- **One command on your own computer**, with no account. See [Run it on your own computer](#run-it-on-your-own-computer)

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                     AI Agent Clients                     │
│          (Cursor, Claude Code, MCP clients)             │
└────────────────────┬────────────────────────────────────┘
                     │ MCP stdio/HTTP
                     ▼
┌─────────────────────────────────────────────────────────┐
│                   MCP Server (stdio/HTTP)               │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐ │
│  │   Context    │  │   Retrieval  │  │   Handoff    │ │
│  │   Compiler   │  │   (Hybrid)   │  │   Protocol   │ │
│  └──────────────┘  └──────────────┘  └──────────────┘ │
└────────────────────┬────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────┐
│              Core Services & Packages                    │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐ │
│  │   Memory     │  │   Ingest     │  │   Policy     │ │
│  │   Core       │  │   Service    │  │   Engine     │ │
│  └──────────────┘  └──────────────┘  └──────────────┘ │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐ │
│  │  Embeddings  │  │   Storage    │  │   Billing    │ │
│  │  (OpenAI/Det)│  │   (S3)       │  │  (LemonSqzy) │ │
│  └──────────────┘  └──────────────┘  └──────────────┘ │
└────────────────────┬────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────┐
│          PostgreSQL (pgvector) + Redis + S3             │
└─────────────────────────────────────────────────────────┘
```

**Services:**
- `mcp-server`: MCP stdio/HTTP transport with 17 tools
- `platform-api`: REST API for web applications (NestJS)
- `ingest-service`: Background ingestion and artifact indexing

**Packages:**
- `db`: Prisma schema and generated client
- `contracts`: Zod schemas and TypeScript types
- `memory-core`: Hybrid retrieval implementation
- `context-compiler`: Context packet and handoff state generation
- `policy-engine`: ACL enforcement and PII redaction
- `auth-middleware`: JWT verification and scope validation
- `embeddings`: OpenAI embeddings, a built-in local model, or deterministic vectors
- `storage`: S3-compatible object storage abstraction
- `billing`: Usage tracking and entitlement enforcement
- `connectors`: External source integrations (Notion, GitHub, etc.)
- `one-brain`: The `one-brain` command that runs everything on one computer

## Features

### Memory Model

| Type | Description | Table |
|------|-------------|-------|
| **Fact** | Key-value data with confidence, validity window, and linking | `facts` |
| **Decision** | Decisions with rationale, alternatives, and status | `decisions` |
| **Task** | Commitments with assignee, status, and due date | `commitments` |
| **Convention** | Working norms (cascading: org → project → individual) | `conventions` |
| **Event** | Append-only audit log of all operations | `event_logs` |
| **Artifact** | Skills, docs, and data files in S3 storage | `artifacts` |

### MCP Tools

| Tool | Purpose |
|------|---------|
| `brain.context_packet` | Session-start context: scoped facts, decisions, tasks |
| `brain.search` | Targeted hybrid retrieval (lexical + vector + recency) |
| `brain.get_timeline` | Chronological event log for a scope |
| `brain.upsert_fact` | Write a durable fact with metadata |
| `brain.record_decision` | Write a decision with rationale |
| `brain.record_task` | Write a task/commitment |
| `brain.feedback` | Rate retrieval quality (1-5 scale) |
| `brain.resume_state` | Session-start: open commitments + recent activity |
| `brain.handoff_state` | Pre-handoff: minimal complete state |
| `brain.state_diff` | Events between two state versions |
| `brain.evidence_trace` | Provenance chain for a fact or decision |
| `brain.capture_event` | Append-only event log entry |
| `brain.get_conventions` | Working norms for a scope |
| `brain.profile` | Zero-query actor profile |
| `brain.fact_history` | Full mutation chain for a fact key |
| `brain.ingest_text` | LLM extraction: markdown/text → facts/decisions/tasks |
| `brain.artifact_list` | List brain artifacts (skills, docs, data) |
| `brain.artifact_read` | Read artifact content from S3 |
| `brain.skills_available` | List available skills for agents |

### Auto-capture

Your agent calls `brain_setup_capture` once. It gets a hook script and a hook token, and installs them with your approval. From then on the agent's hooks send each event to One Brain.

- The hook hands the event to a background process and returns at once, so it does not slow the agent down.
- The hook needs `bash` and `curl`.
- With `OPENAI_API_KEY` set, One Brain turns each session into decisions, facts and tasks. Each extraction also sends up to 40 of the newest records that capture already made for you, so the same thing is not saved twice.

### Retrieval Features

- **Typed recency decay**: Different half-lives for tasks (7d), events (14d), facts (30d), decisions (60d)
- **Conflict resolution**: Auto-merge similar facts, supersede outdated ones
- **Validity windows**: Facts have `validUntil` timestamps, enforced in queries
- **Memory tiers**: Session (24h auto-expire), user, org
- **Fact linking**: Rich graph with `supersedes`, `extends`, `derives` relationships
- **Category tagging**: Free-form domain categorization

## Run it on your own computer

```bash
npx one-brain
```

```bash
curl -fsSL https://raw.githubusercontent.com/Paul-Taiwo/one_brain/main/install.sh | sh
```

You need Node 22. It runs on macOS and Linux. Windows is not supported yet.

Connect Claude Code:

```bash
claude mcp add one-brain -- npx -y one-brain mcp
```

Connect other agents with this config:

```json
{
  "mcpServers": {
    "one-brain": {
      "command": "npx",
      "args": ["-y", "one-brain", "mcp"]
    }
  }
}
```

You pick a search mode at setup. These numbers come from a simulated workspace of 800 records, 120 searches that reuse a record's words and 160 that use different words.

| Mode | Same words, right record first | Different words, right record in top 10 |
|------|-------------------------------|-----------------------------------------|
| Text | 116 of 120 | 12 of 160 |
| By meaning, built-in model | 115 of 120 | 80 of 160 |
| By meaning, OpenAI key | 117 of 120 | 112 of 160 |

Every mode downloads the database program (pg0, from GitHub) and a Prisma runtime (from npm and Prisma's binaries host) when it is installed, or on first run. Text needs no model. The built-in mode also installs a runtime of about 390 MB from npm and a 23 MB model from Hugging Face. The model runs on your machine. The OpenAI mode sends the text of records and searches to OpenAI.

After your agent sets up auto-capture, hooks send what happens in a session to the local server on your computer. With an OpenAI key and a yes at setup, One Brain turns sessions into decisions, facts and tasks.

Nothing leaves your machine by default. With an OpenAI key, record text goes to OpenAI for embeddings. If extraction is on, prompts, tool inputs and tool results go to OpenAI too, along with up to 40 of the newest records capture already made. Extraction uses the `gpt-6.1-terra` model, and OpenAI bills your key for it.

The skill and artifact tools need file storage, so they are hidden on your own computer. `brain_ingest_text` shows only when extraction is on.

| Command | What it does |
|---------|--------------|
| `one-brain` | Set up if needed, start everything, then show status and how to connect an agent. |
| `one-brain setup` | Change your email, search mode and extraction settings. |
| `one-brain status` | Show what is running and how many records you have. |
| `one-brain stop` | Stop the local server and the database. |

### What it puts on your computer

- A folder at `~/.one-brain`. Set `ONE_BRAIN_HOME` to put it somewhere else. It takes about 300 MB in text mode and about 700 MB with the built-in model (measured on macOS arm64, 2026-12-17).
- The folder is private to your account. One Brain makes it that way, and checks it before it reads or runs anything inside. It refuses a folder that another user could change, and a folder whose full path is longer than 90 bytes.
- Hook files in `~/.config/onebrain`, once your agent sets up auto-capture.
- A database and a small local server. They keep running in the background until you run `one-brain stop`. The local server listens on a socket file in the One Brain folder and opens no network port.

The first run needs the network and takes about a minute. Auto-capture needs `bash` and `curl`.

### Remove it

1. Run `one-brain stop`.
2. Delete `~/.one-brain`. This deletes your records.
3. Remove the hook entries your agent added to its settings. Then delete `~/.config/onebrain`, unless you also use hosted One Brain on this computer. Its hook files live there too.
4. Run `npm uninstall -g one-brain`.

It is free to run on your own computer or your own server.

To host it yourself instead, follow the steps below.

## Quick Start

### Prerequisites

- Node.js 22+
- pnpm 9.15.4+
- Docker and Docker Compose
- PostgreSQL with pgvector extension

### Installation

```bash
# Clone the repository
git clone https://github.com/Paul-Taiwo/one_brain.git
cd one_brain

# Install dependencies
pnpm install

# Start PostgreSQL and Redis
docker compose up -d

# Copy environment variables
cp .env.example .env

# Run database migrations
pnpm db:migrate:dev

# Verify setup
pnpm validate
```

### Configuration

Edit `.env` with your settings:

```bash
# Database
DATABASE_URL=postgresql://one_brain:one_brain@localhost:55432/one_brain

# JWT authentication
JWT_SECRET=your-secret-here  # Generate with: openssl rand -hex 32

# Embeddings (deterministic or openai)
EMBEDDING_PROVIDER=deterministic
# OPENAI_API_KEY=sk-...  # Required if EMBEDDING_PROVIDER=openai

# MCP stdio defaults (for local testing)
MCP_DEFAULT_SUB=local-user
MCP_DEFAULT_TENANT_ID=tenant-1
MCP_DEFAULT_SCOPES=brain.read,brain.write

# S3-compatible storage (optional, required for artifacts)
# STORAGE_BUCKET=my-bucket
# STORAGE_REGION=us-east-1
# STORAGE_ACCESS_KEY_ID=...
# STORAGE_SECRET_ACCESS_KEY=...
```

## Usage

### As an MCP Server (stdio)

The primary use case is running One Brain as an MCP server that AI agents connect to.

**1. Configure your MCP client**

For Cursor, add to your MCP settings:

```json
{
  "mcpServers": {
    "one_brain": {
      "command": "pnpm",
      "args": ["--silent", "-C", "/path/to/one_brain", "mcp:stdio"],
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

For Claude Code, add to `~/.config/claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "one_brain": {
      "command": "pnpm",
      "args": ["--silent", "-C", "/path/to/one_brain", "mcp:stdio"],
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

**2. Start your MCP client**

The client will automatically spawn the One Brain MCP server and communicate via stdio.

**3. Use One Brain tools**

Your agent can now use tools like:
- `brain.context_packet` to load session context
- `brain.search` to query memory
- `brain.upsert_fact` to store information
- `brain.record_decision` to track decisions
- `brain.handoff_state` to prepare for handoffs

### As an HTTP Server

```bash
# Start the platform API (REST endpoints)
pnpm dev:platform-api
```

The API will be available at `http://localhost:3000` (configurable via `PORT`).

### Running Tests

```bash
# All tests
pnpm test

# Specific package tests
pnpm --filter @one-brain/mcp-server test
pnpm --filter @one-brain/memory-core test

# Evaluation harness (release gates)
pnpm m3:eval
```

### Full Validation

```bash
# Run all checks: lint, typecheck, tests, migrations, eval gates
pnpm validate
```

## Development

### Project Structure

```
one_brain/
├── services/
│   ├── mcp-server/          # MCP stdio/HTTP server
│   ├── platform-api/        # REST API (NestJS)
│   └── ingest-service/      # Background ingestion
├── packages/
│   ├── db/                  # Prisma schema + client
│   ├── contracts/           # Zod schemas + types
│   ├── memory-core/         # Hybrid retrieval
│   ├── context-compiler/    # Context compilation
│   ├── policy-engine/       # ACL + PII redaction
│   ├── auth-middleware/     # JWT verification
│   ├── embeddings/          # OpenAI, local model, deterministic
│   ├── storage/             # S3 abstraction
│   ├── billing/             # Usage tracking
│   ├── connectors/          # External integrations
│   └── one-brain/           # The one-brain command
├── eval_harness/            # Release-gated evals
├── infra/migrations/        # Raw SQL migrations
└── docs/                    # Architecture + planning
```

### Available Scripts

```bash
pnpm build           # Build all packages
pnpm lint            # Lint all packages
pnpm typecheck       # Type check all packages
pnpm test            # Run all tests
pnpm validate        # Full validation pipeline
pnpm mcp:stdio       # Run MCP server (stdio)
pnpm dev:platform-api # Run platform API + ingest worker
pnpm db:generate     # Generate Prisma client
pnpm db:migrate:dev  # Run database migrations (dev)
pnpm db:migrate      # Run database migrations (prod)
pnpm m3:eval         # Run evaluation harness
```

### Embedding Providers

One Brain supports three embedding providers:

**Deterministic (default):**
- Hash-based vectors, no external API
- Consistent, fast, works offline
- Perfect for development and testing

**OpenAI:**
- Uses OpenAI's embedding API
- Higher quality semantic search
- Requires `OPENAI_API_KEY`
- Fails the write when the key is missing. It never falls back to deterministic vectors, because the two cannot be compared

**Local:**
- A small model, `Xenova/all-MiniLM-L6-v2`, that runs on the machine
- No API key, and no text leaves the machine
- The `one-brain` command installs its runtime and turns it on when you pick the built-in search mode. It sets `EMBEDDING_PROVIDER=local` and `ONE_BRAIN_EMBED_RUNTIME`, the folder where `@huggingface/transformers` is installed

Set `EMBEDDING_PROVIDER=openai` and provide `OPENAI_API_KEY` to use OpenAI embeddings.

### Database Migrations

Migrations are raw SQL files in `infra/migrations/`:

```bash
# Create a new migration
# 1. Add files: infra/migrations/NNN_description.{up,down}.sql
# 2. Apply it:
pnpm db:migrate:dev

# Production migrations
pnpm db:migrate

# Check migration status
pnpm migration:check
```

### Evaluation Harness

One Brain includes a release-gated evaluation harness. A release passes only when every gate below passes.

**Current gates:**
- **Safety:** 0 scope leaks (tenant isolation) and 0 PII violations
- **Governance:** citation coverage ≥ 99%
- **Quality:** citation coverage ≥ 95%
- **Recall:** 100% recall on the gold cases
- **Performance:** p95 context packet read latency ≤ 800ms, and p95 write latency < 100ms for facts, decisions and tasks
- **Adversarial:** 0 adversarial policy failures
- **Pilots:** every pilot flow passes, with at least 3 flows
- **Continuity:** across at least 3 scenarios, client switching, resume, task, decision, current fact and next step recovery are all 100%, evidence coverage is 100%, and there are 0 stale fact leaks, 0 private fact leaks and 0 missing context incidents

Run evaluations:

```bash
pnpm m3:eval
```

Artifacts are written to `eval_harness/artifacts/latest/`.

## Deployment

### Environment Variables (Production)

Required:
- `DATABASE_URL`: PostgreSQL connection string (must include pgvector)
- `JWT_SECRET`: Strong secret for JWT signing (min 32 bytes)
- `EMBEDDING_PROVIDER`: `deterministic` or `openai`
- `OPENAI_API_KEY`: Required if using OpenAI embeddings

Optional:
- `PORT`: HTTP server port (default 3000, auto-set by Railway)
- `ALLOWED_ORIGINS`: CORS origins (comma-separated)
- `OPENAI_CAPTURE_MODEL`: Model for extraction from agent sessions (default `gpt-6.1-terra`)
- `OPENAI_INGEST_MODEL`: Model for extraction from text, uploads and connectors (default `gpt-4o-mini`)
- `STORAGE_BUCKET`: S3 bucket for artifacts
- `STORAGE_REGION`: S3 region
- `STORAGE_ACCESS_KEY_ID`: S3 access key
- `STORAGE_SECRET_ACCESS_KEY`: S3 secret key
- `STORAGE_ENDPOINT`: Custom S3 endpoint (for R2, MinIO, etc.)
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Google OAuth
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: GitHub OAuth
- `LEMONSQUEEZY_API_KEY`: Billing integration
- `LEMONSQUEEZY_WEBHOOK_SECRET`: Billing webhook verification

### Railway Deployment

One Brain deploys easily to Railway:

1. Connect your GitHub repository
2. Set environment variables in Railway dashboard
3. Railway will automatically:
   - Install dependencies
   - Run migrations (`pnpm db:migrate`)
   - Start the platform API

See `docs/ops/railway-deployment.md` for detailed instructions.

### Docker

```bash
# Start PostgreSQL and Redis
docker compose up -d

# Build and run One Brain services
# (Add custom Dockerfile for production deployment)
```

## Roadmap

### Implemented
- ✅ 17 MCP tools with typed schemas
- ✅ Hybrid retrieval (lexical + vector + recency)
- ✅ Multi-tenant JWT authentication
- ✅ Scope-based access control
- ✅ LLM-powered ingestion
- ✅ Artifact storage (skills, docs, data)
- ✅ Release-gated evaluation harness
- ✅ Auto-conflict resolution
- ✅ Fact validity windows
- ✅ Memory tiers (session/user/org)
- ✅ Convention cascading
- ✅ CI/CD pipeline
- ✅ One command to run it on your own computer (`npx one-brain`)
- ✅ Built-in embedding model that needs no API key
- ✅ Auto-capture from agent hooks, with extraction from agent sessions

### Planned
- Outbound webhooks for event subscriptions
- Passive ingestion connectors (GitHub, Notion, Drive)
- Point-in-time queries (`asOf` parameter)
- Multimodal ingestion (PDF, image, audio)
- Graph traversal at query time
- REST SDK for web clients
- Performance optimizations (caching, read replicas)

See `docs/planning/V2_IMPLEMENTATION_ROADMAP.md` for details.

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

Maintainers: run `node build.mjs` in `packages/one-brain` before `npm pack` or `npm publish`. npm skips the `prepack` build when install scripts are turned off.

## Security

For security concerns, please see [SECURITY.md](SECURITY.md). Do not open public issues for vulnerabilities.

## License

MIT License. See [LICENSE](LICENSE) for details.

Copyright (c) 2026 Paul Taiwo

## Citation

If you use One Brain in your research or project, please cite:

```bibtex
@software{taiwo2026onebrain,
  author = {Taiwo, Paul},
  title = {One Brain: A Continuity Operating Layer for AI Agents},
  year = {2026},
  url = {https://github.com/Paul-Taiwo/one_brain}
}
```
