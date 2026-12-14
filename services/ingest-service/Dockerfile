# syntax=docker/dockerfile:1.7
#
# OneBrain ingest worker — BullMQ consumers (document-upload, connector-sync)
# plus the projection-queue sweeper and connector reconcile loop.
#
# Build context MUST be the monorepo root (one_brain/), because the
# ingest-service package depends on workspace siblings via workspace:*.
#
# Example (from repo root):
#   docker build -f services/ingest-service/Dockerfile -t one-brain-worker .
#
# Railway: set the service Root Directory to "/" and the Dockerfile path
# to "services/ingest-service/Dockerfile".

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

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY packages/db packages/db
RUN pnpm --filter @one-brain/db generate

# ---------------------------------------------------------------------
# runtime stage — copy source and run via tsx
# ---------------------------------------------------------------------
FROM deps AS runtime

COPY packages packages
COPY services services
COPY eval_harness eval_harness
COPY scripts scripts
COPY infra infra

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

WORKDIR /repo/services/ingest-service
CMD ["pnpm", "start:worker"]
