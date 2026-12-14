# syntax=docker/dockerfile:1.7
#
# Build context MUST be the monorepo root (one_brain/), because the
# mcp-server package depends on workspace siblings via workspace:*.
#
# Example (from repo root):
#   docker build -f services/mcp-server/Dockerfile -t one-brain-mcp .
#
# Railway: set the service Root Directory to "/" and the Dockerfile path
# to "services/mcp-server/Dockerfile".

FROM node:22-alpine AS base
# Install OpenSSL 3 system libraries. node:22-alpine doesn't ship libssl.so.3
# at the system level, so Prisma's platform detection falls back to the old
# `linux-musl` engine (which needs libssl 1.1.x, also absent). Installing
# openssl makes detection pick `linux-musl-openssl-3.0.x` instead.
RUN apk add --no-cache openssl
# Install pnpm directly via npm. We avoid `corepack prepare pnpm@9` because
# Node ships with frozen integrity keys that reject newer pnpm releases on
# fresh installs (Railway's builder hits this).
RUN npm install -g pnpm@9.15.4
WORKDIR /repo

# ---------------------------------------------------------------------
# deps stage — install workspace dependencies with a cache-friendly layer
# ---------------------------------------------------------------------
FROM base AS deps

# Copy lockfile + workspace manifest first so the install layer is cached
# whenever only source code changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY tsconfig.base.json ./

# Copy every package.json so pnpm can resolve the workspace graph.
COPY services/mcp-server/package.json services/mcp-server/
COPY packages/context-compiler/package.json packages/context-compiler/
COPY services/ingest-service/package.json services/ingest-service/
COPY packages/memory-core/package.json packages/memory-core/
COPY packages/policy-engine/package.json packages/policy-engine/
COPY services/platform-api/package.json services/platform-api/
COPY packages/auth-middleware/package.json packages/auth-middleware/
COPY packages/billing/package.json packages/billing/
COPY packages/connectors/package.json packages/connectors/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/embeddings/package.json packages/embeddings/
COPY packages/storage/package.json packages/storage/
COPY eval_harness/package.json eval_harness/

# `--ignore-scripts` skips the root postinstall (`pnpm db:generate`) until
# the schema is in place. We run it explicitly below.
# Note: Railway's BuildKit rejects standard --mount=type=cache id= syntax,
# so we install without a cache mount.
RUN pnpm install --frozen-lockfile --ignore-scripts

# Copy the Prisma schema and generate the client.
COPY packages/db packages/db
RUN pnpm --filter @one-brain/db generate

# ---------------------------------------------------------------------
# runtime stage — copy source and run via tsx
# ---------------------------------------------------------------------
FROM deps AS runtime

# Copy the rest of the workspace source. Ordering keeps the deps layer
# reusable across most code-only changes.
COPY packages packages
COPY services services
COPY eval_harness eval_harness
COPY scripts scripts
COPY infra infra

ENV NODE_ENV=production
ENV PORT=3030
EXPOSE 3030

# tsx loads TypeScript directly so we don't need a build step for a
# workspace where every package's main is src/index.ts.
WORKDIR /repo/services/mcp-server
CMD ["pnpm", "start"]
