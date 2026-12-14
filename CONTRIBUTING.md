# Contributing to One Brain

Thank you for your interest in contributing to One Brain!

## Development Setup

1. **Prerequisites**
   - Node.js 22+
   - pnpm 9.15.4+
   - Docker and Docker Compose
   - PostgreSQL with pgvector extension

2. **Clone and Install**
   ```bash
   git clone https://github.com/Paul-Taiwo/one_brain.git
   cd one_brain
   pnpm install
   ```

3. **Start Dependencies**
   ```bash
   docker compose up -d
   ```

4. **Configure Environment**
   ```bash
   cp .env.example .env
   # Edit .env with your local settings
   ```

5. **Run Database Migrations**
   ```bash
   pnpm db:migrate:dev
   ```

6. **Verify Setup**
   ```bash
   pnpm validate
   ```

## Development Workflow

### Running Tests
```bash
# All tests
pnpm test

# Specific package
pnpm --filter @one-brain/mcp-server test
pnpm --filter @one-brain/platform-api test
```

### Type Checking
```bash
pnpm typecheck
```

### Linting
```bash
pnpm lint
```

### Running the MCP Server
```bash
# Stdio mode (for MCP clients)
pnpm mcp:stdio

# HTTP mode
pnpm dev:platform-api
```

### Full Validation
```bash
# Run all checks (lint, typecheck, tests, migrations, eval gates)
pnpm validate
```

## Code Standards

### Code Comments
Do not add explanatory comments to code. Comments should only be used for a single line documenting a constraint the code cannot express.

### TypeScript
- Strict mode is enabled throughout
- All imports must be at the top of the file
- Use exhaustive switch handling for union types and enums
- Use Zod for all I/O validation

### Testing
- Tests are required for all new service functions
- Run `pnpm validate` before submitting a PR

### Commits
- Write clear, descriptive commit messages
- Keep commits focused on a single logical change

## Project Structure

```
one_brain/
├── services/
│   ├── mcp-server/          # MCP stdio/HTTP server (17 tools)
│   ├── platform-api/        # REST API for web app
│   └── ingest-service/      # LLM-powered ingestion
├── packages/
│   ├── db/                  # Prisma schema + client
│   ├── contracts/           # Zod schemas + TypeScript types
│   ├── auth-middleware/     # JWT verification
│   ├── embeddings/          # OpenAI + deterministic embeddings
│   ├── memory-core/         # Hybrid retrieval
│   ├── context-compiler/    # Context packet compilation
│   ├── policy-engine/       # ACL enforcement
│   ├── storage/             # S3-compatible storage
│   ├── billing/             # Usage tracking + entitlements
│   └── connectors/          # External source integrations
├── eval_harness/            # Release-gated evaluation
└── infra/migrations/        # Raw SQL migrations
```

## Pull Request Process

1. Create a feature branch from `main`
2. Make your changes
3. Run `pnpm validate` to ensure all checks pass
4. Commit and push your changes
5. Open a pull request with a clear description
6. Wait for CI to pass
7. Address any review feedback

## Reporting Issues

When reporting bugs, please include:
- One Brain version
- Node.js version
- Operating system
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs or error messages

## Questions?

Open an issue for questions or discussions about contributing.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
