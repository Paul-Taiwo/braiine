# M7 — Brain Artifact Layer: MCP Core Implementation Plan

**Date:** 2026-03-15  
**Status:** Ready to implement  
**Scope:** DB model · S3 storage package · Artifact service · 3 new MCP tools · `brain.profile` enhancement  
**Out of scope:** REST upload endpoint (future user API) · UI

---

## Background: How Skills Work (Research Summary)

The SKILL.md format is an **open standard** (agentskills.io, Dec 2025) adopted by Claude Code, OpenAI Codex, OpenClaw, Cursor, GitHub Copilot and 27+ tools.

### SKILL.md file format

```
skill-name/
├── SKILL.md          ← required (YAML frontmatter + Markdown body)
├── scripts/          ← optional: executable code
├── references/       ← optional: docs loaded on demand
└── assets/           ← optional: templates, images
```

Frontmatter spec:
```yaml
---
name: notion-integration          # max 64 chars, lowercase-numbers-hyphens
description: >                    # max 1024 chars — THIS IS THE TRIGGER CONDITION
  Automates Notion page creation. Use when user says "create a Notion page",
  "update Notion", "add to Notion", or "write to my wiki".
allowed-tools: Read, Write        # optional, space-delimited
metadata:                         # optional key-value
  version: 1.0.0
  author: acme-team
---

## Instructions
Full markdown body — loaded by the agent only when it decides the skill is relevant.
```

### Three-level progressive disclosure (critical)

| Level | Content | Loaded when | Token cost |
|---|---|---|---|
| L1 | `name` + `description` only | Always, at session start | ~100 tokens/skill |
| L2 | Full `SKILL.md` body | Agent decides skill is relevant | <5k tokens |
| L3 | `scripts/`, `references/` files | On demand during execution | Pay per use |

**The `description` field IS the trigger condition** — agents use it to decide whether to activate a skill. It must describe both what the skill does AND when to use it, with specific trigger phrases.

### Implication for One Brain

- `brain.profile` injects **L1 only** (name + description) — keeps profile responses lean
- `brain.skills_available` returns **L1 list** — name + description per skill
- `brain.artifact_read` returns **L2** — full SKILL.md content fetched from S3
- Agents call `brain.artifact_read` when they decide to use a specific skill
- `parsedMeta` in DB stores only frontmatter fields — body stays in S3

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Future REST Upload Path (not M7)                           │
│                                                             │
│  POST /artifacts ──► artifact.ts ──► S3 (full content)     │
│        (user API)    (createArtifact) ──► artifacts table   │
│                                    ──► vector_records       │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│  MCP Retrieval (M7 scope)                                   │
│                                                             │
│  AI Agent                                                   │
│   │                                                         │
│   ├── brain.profile ──────────► DB: artifacts (L1 only)    │
│   │   (enhanced)               injects name+desc into      │
│   │                            formattedPrompt             │
│   │                                                         │
│   ├── brain.skills_available ──► DB: artifacts (L1 list)   │
│   │                                                         │
│   ├── brain.artifact_list ────► DB: artifacts (metadata)   │
│   │                                                         │
│   └── brain.artifact_read ────► DB: artifact record        │
│                                 S3: full content (L2)       │
└─────────────────────────────────────────────────────────────┘
```

---

## Implementation Steps

### Step 1 — DB Model

**File:** [`packages/db/prisma/schema.prisma`](../../packages/db/prisma/schema.prisma)

Add `artifacts Artifact[]` to the `Tenant` model relations.

Add new model:

```prisma
model Artifact {
  id           String   @id
  tenantId     String   @map("tenant_id")
  name         String                        // mirrors SKILL.md frontmatter `name`
  description  String?                       // mirrors SKILL.md frontmatter `description`
  artifactType String   @map("artifact_type") // "skill" | "doc" | "data"
  mimeType     String   @map("mime_type")    // "text/markdown" | "text/plain" | etc
  storageKey   String   @map("storage_key")  // S3 key: {tenantId}/artifacts/{id}/{filename}
  sizeBytes    BigInt   @map("size_bytes")
  visibility   String   @default("private")  // "private" | "project" | "team" | "org"
  scopeType    String   @map("scope_type")   // mirrors SharedScope
  scopeId      String   @map("scope_id")
  projectId    String?  @map("project_id")
  vectorized   Boolean  @default(false)
  chunkCount   Int      @default(0)          @map("chunk_count")
  parsedMeta   Json     @default("{}")       @map("parsed_meta")
  storedBy     String?  @map("stored_by")
  createdAt    DateTime @default(now())      @map("created_at")
  updatedAt    DateTime @default(now()) @updatedAt @map("updated_at")

  tenant Tenant @relation(fields: [tenantId], references: [id])

  @@index([tenantId, artifactType, visibility, scopeType, scopeId], map: "idx_artifacts_tenant_type_scope")
  @@index([tenantId, scopeType, scopeId, createdAt(sort: Desc)],    map: "idx_artifacts_tenant_scope_created")
  @@map("artifacts")
}
```

`parsedMeta` schema for `artifactType = "skill"` (mirrors SKILL.md frontmatter exactly):

```json
{
  "name": "notion-integration",
  "description": "Automates Notion... Use when user says...",
  "allowedTools": "Read,Write",
  "metadata": { "version": "1.0.0", "author": "acme-team" }
}
```

For `artifactType = "doc"` or `"data"`, `parsedMeta` is `{}`.

Run after editing:
```bash
pnpm db:generate
```

---

### Step 2 — Migration

**Files:**
- `infra/migrations/010_artifacts.up.sql`
- `infra/migrations/010_artifacts.down.sql`

**010_artifacts.up.sql:**
```sql
CREATE TABLE artifacts (
  id            TEXT        NOT NULL PRIMARY KEY,
  tenant_id     TEXT        NOT NULL REFERENCES tenants(id),
  name          TEXT        NOT NULL,
  description   TEXT,
  artifact_type TEXT        NOT NULL,
  mime_type     TEXT        NOT NULL,
  storage_key   TEXT        NOT NULL,
  size_bytes    BIGINT      NOT NULL DEFAULT 0,
  visibility    TEXT        NOT NULL DEFAULT 'private',
  scope_type    TEXT        NOT NULL,
  scope_id      TEXT        NOT NULL,
  project_id    TEXT,
  vectorized    BOOLEAN     NOT NULL DEFAULT FALSE,
  chunk_count   INTEGER     NOT NULL DEFAULT 0,
  parsed_meta   JSONB       NOT NULL DEFAULT '{}',
  stored_by     TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_artifacts_tenant_type_scope
  ON artifacts (tenant_id, artifact_type, visibility, scope_type, scope_id);

CREATE INDEX idx_artifacts_tenant_scope_created
  ON artifacts (tenant_id, scope_type, scope_id, created_at DESC);
```

**010_artifacts.down.sql:**
```sql
DROP TABLE IF EXISTS artifacts;
```

---

### Step 3 — Storage Package

**New package:** `packages/storage/`

**`packages/storage/package.json`:**
```json
{
  "name": "@one-brain/storage",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "types": "src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": {
    "lint": "eslint src --ext .ts",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run --passWithNoTests"
  },
  "dependencies": {
    "@aws-sdk/client-s3": "^3.0.0"
  }
}
```

**`packages/storage/tsconfig.json`:** extends root `../../tsconfig.base.json`.

**`packages/storage/src/index.ts`:**

```typescript
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

export type StorageConfig = {
  bucket: string;
  region: string;
  endpoint?: string;
};

export function loadStorageConfig(): StorageConfig {
  const bucket = process.env.STORAGE_BUCKET;
  const region = process.env.STORAGE_REGION ?? "us-east-1";
  if (!bucket) throw new Error("STORAGE_BUCKET env var is required");
  return { bucket, region, endpoint: process.env.STORAGE_ENDPOINT };
}

function makeClient(config: StorageConfig): S3Client {
  return new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {})
  });
}

export async function putObject(
  key: string,
  body: Buffer | string,
  contentType: string
): Promise<void> {
  const config = loadStorageConfig();
  const client = makeClient(config);
  await client.send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: body,
    ContentType: contentType
  }));
}

export async function getObject(key: string): Promise<{ body: string; contentType: string }> {
  const config = loadStorageConfig();
  const client = makeClient(config);
  const result = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
  const body = await result.Body!.transformToString("utf-8");
  return { body, contentType: result.ContentType ?? "application/octet-stream" };
}

export async function deleteObject(key: string): Promise<void> {
  const config = loadStorageConfig();
  const client = makeClient(config);
  await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
}
```

Environment variables:
| Variable | Required | Description |
|---|---|---|
| `STORAGE_BUCKET` | Yes | S3 bucket name |
| `STORAGE_REGION` | No (default `us-east-1`) | AWS region |
| `AWS_ACCESS_KEY_ID` | Yes (or instance role) | AWS credentials |
| `AWS_SECRET_ACCESS_KEY` | Yes (or instance role) | AWS credentials |
| `STORAGE_ENDPOINT` | No | Custom endpoint for MinIO / Cloudflare R2 |

Also add `@one-brain/storage` to `pnpm-workspace.yaml` packages list if not auto-discovered by glob.

---

### Step 4 — Artifact Service

**New file:** `services/ingest-service/src/artifact.ts`

#### Types

```typescript
export type ArtifactCreate = {
  id: string;
  tenantId: string;
  name: string;
  artifactType: "skill" | "doc" | "data";
  mimeType: string;
  content: string;           // text content (upload API provides this)
  visibility: "private" | "project" | "team" | "org";
  scopeType: string;
  scopeId: string;
  projectId?: string;
  storedBy?: string;
};

export type ArtifactListOpts = {
  type?: "skill" | "doc" | "data";
  limit?: number;
};

export type ParsedSkillMeta = {
  name: string;
  description: string;
  allowedTools?: string;
  metadata?: Record<string, unknown>;
};
```

#### `parseSkillFrontmatter(content: string): ParsedSkillMeta`

Parses YAML frontmatter from a SKILL.md file. Extracts `name`, `description`, `allowed-tools`, `metadata`.  
Uses a simple regex-based YAML parser (no full YAML lib needed — frontmatter is always flat key-value or one-level nested).  
**Does NOT parse the markdown body** — full content stays in S3.

```typescript
// Pattern: extract between opening and closing ---
function parseSkillFrontmatter(content: string): ParsedSkillMeta {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return { name: "unknown", description: "" };
  // parse lines: key: value
  // return { name, description, allowedTools, metadata }
}
```

#### `createArtifact(params: ArtifactCreate): Promise<{ id: string }>`

1. Build S3 key: `{tenantId}/artifacts/{id}/{sanitized_filename}`
2. `putObject(key, content, mimeType)` — store in S3
3. If `artifactType === "skill"`: call `parseSkillFrontmatter(content)` → populate `parsedMeta`
4. Insert into `artifacts` table via Prisma
5. If `mimeType` starts with `text/`: call `indexArtifactChunks(id, tenantId, content)`
6. Update `vectorized = true`, `chunkCount = N` on the artifact record

#### `listArtifacts(tenantId, actorId, scope, opts?): Promise<Artifact[]>`

DB query with visibility OR filter:
```typescript
where: {
  tenantId,
  ...(opts?.type ? { artifactType: opts.type } : {}),
  OR: [
    { visibility: "private", storedBy: actorId },
    { visibility: "project", projectId: scope.projectId ?? undefined },
    { visibility: "team",    scopeType: "team", scopeId: scope.scopeId },
    { visibility: "org" }
  ]
},
orderBy: { createdAt: "desc" },
take: opts?.limit ?? 50
```

#### `readArtifact(tenantId, actorId, artifactId): Promise<{ record: Artifact; content: string }>`

1. `prisma.artifact.findFirst({ where: { id: artifactId, tenantId } })`
2. Verify access: same visibility check as `listArtifacts` — throw `UNAUTHORIZED_SCOPE` if denied
3. `getObject(record.storageKey)` → return `{ record, content: body }`

#### `indexArtifactChunks(artifactId, tenantId, content): Promise<number>`

Split text into chunks of ≤400 words, then for each chunk:
```typescript
await upsertVectorRecord({
  tenantId,
  sourceTable: "artifacts",
  sourceId: `${artifactId}:chunk:${i}`,
  chunkText: chunk,
  metadata: { artifactId, chunkIndex: i }
});
```
Returns chunk count.

**Export from `services/ingest-service/src/index.ts`:**
```typescript
export { createArtifact, listArtifacts, readArtifact } from "./artifact.js";
```

---

### Step 5 — Contracts

**File:** [`packages/contracts/src/index.ts`](../../packages/contracts/src/index.ts)

#### New schemas to add

```typescript
export const ArtifactTypeSchema = z.enum(["skill", "doc", "data"]);
export const ArtifactVisibilitySchema = z.enum(["private", "project", "team", "org"]);

// brain.artifact_list
export const ArtifactListInputSchema = z.object({
  tenantId:   z.string(),
  actorId:    z.string(),
  scope:      SharedScopeSchema,
  type:       ArtifactTypeSchema.optional(),
  limit:      z.number().int().min(1).max(100).default(50)
});

export const ArtifactListOutputSchema = z.object({
  artifacts: z.array(z.object({
    id:           z.string(),
    name:         z.string(),
    artifactType: ArtifactTypeSchema,
    description:  z.string().nullable(),
    visibility:   ArtifactVisibilitySchema,
    sizeBytes:    z.number(),
    createdAt:    z.string()
  }))
});

// brain.artifact_read — returns L2 content from S3
export const ArtifactReadInputSchema = z.object({
  tenantId:   z.string(),
  actorId:    z.string(),
  artifactId: z.string()
});

export const ArtifactReadOutputSchema = z.object({
  id:          z.string(),
  name:        z.string(),
  description: z.string().nullable(),
  artifactType: ArtifactTypeSchema,
  mimeType:    z.string(),
  content:     z.string(),   // full SKILL.md body or doc text (L2)
  parsedMeta:  z.record(z.unknown())
});

// brain.skills_available — returns L1 list (name + description only)
export const SkillsAvailableInputSchema = z.object({
  tenantId: z.string(),
  actorId:  z.string(),
  scope:    SharedScopeSchema
});

export const SkillsAvailableOutputSchema = z.object({
  skills: z.array(z.object({
    id:          z.string(),
    name:        z.string(),
    description: z.string().nullable()   // L1 only — agent calls brain.artifact_read for L2
  }))
});
```

#### Extend `McpToolNameSchema`

Add three new values:
```typescript
"brain.artifact_list",
"brain.artifact_read",
"brain.skills_available"
```

#### Extend `ProfileOutputSchema`

Add optional field:
```typescript
availableSkills: z.array(z.object({
  id:          z.string(),
  name:        z.string(),
  description: z.string().nullable()   // L1 only
})).optional()
```

Add corresponding TypeScript exports.

---

### Step 6 — MCP Tools

**File:** [`services/mcp-server/src/index.ts`](../../services/mcp-server/src/index.ts)

**`services/mcp-server/package.json`:** add `"@one-brain/storage": "workspace:*"` to dependencies.

#### Add to `TOOL_TO_SCOPE`

```typescript
"brain.artifact_list":    "brain.read",
"brain.artifact_read":    "brain.read",
"brain.skills_available": "brain.read"
```

#### Import additions

```typescript
import {
  ArtifactListInputSchema, ArtifactListOutputSchema,
  ArtifactReadInputSchema, ArtifactReadOutputSchema,
  SkillsAvailableInputSchema, SkillsAvailableOutputSchema
} from "@one-brain/contracts";
import { listArtifacts, readArtifact } from "@one-brain/ingest-service";
```

#### `brain.artifact_list` handler

```typescript
"brain.artifact_list": async (input) => {
  const safe = ArtifactListInputSchema.parse(coerceScope(input, claims.sub));
  const artifacts = await listArtifacts(safe.tenantId, safe.actorId, safe.scope, {
    type: safe.type,
    limit: safe.limit
  });
  return ArtifactListOutputSchema.parse({
    artifacts: artifacts.map((a) => ({
      id:           a.id,
      name:         a.name,
      artifactType: a.artifactType,
      description:  a.description,
      visibility:   a.visibility,
      sizeBytes:    Number(a.sizeBytes),
      createdAt:    a.createdAt.toISOString()
    }))
  });
}
```

#### `brain.artifact_read` handler

```typescript
"brain.artifact_read": async (input) => {
  const safe = ArtifactReadInputSchema.parse(input);
  const { record, content } = await readArtifact(safe.tenantId, safe.actorId, safe.artifactId);
  return ArtifactReadOutputSchema.parse({
    id:           record.id,
    name:         record.name,
    description:  record.description,
    artifactType: record.artifactType,
    mimeType:     record.mimeType,
    content,                              // full L2 content from S3
    parsedMeta:   record.parsedMeta as Record<string, unknown>
  });
}
```

#### `brain.skills_available` handler

```typescript
"brain.skills_available": async (input) => {
  const safe = SkillsAvailableInputSchema.parse(coerceScope(input, claims.sub));
  const skills = await listArtifacts(safe.tenantId, safe.actorId, safe.scope, { type: "skill" });
  return SkillsAvailableOutputSchema.parse({
    skills: skills.map((s) => ({
      id:          s.id,
      name:        s.name,
      description: s.description   // L1 only — agent calls brain.artifact_read for full body
    }))
  });
}
```

#### Enhance `brain.profile`

In the `Promise.all` array, add a parallel skills query:

```typescript
const [identityFacts, openTasks, recentDecisions, conventions, searchHits, availableSkills] =
  await Promise.all([
    // ... existing 5 queries unchanged ...
    listArtifacts(tenantId, actorId, scope, { type: "skill", limit: 20 })
  ]);
```

Append to `formattedPrompt` if skills exist:

```typescript
const skillLines = availableSkills
  .map((s) => `- **${s.name}**: ${s.description ?? ""}`)
  .join("\n");

const formattedPrompt = [
  // ... existing sections ...
  skillLines ? `## Available Skills\n${skillLines}` : ""
].filter((p) => p.length > 0).join("\n\n");
```

Add to `ProfileOutputSchema.parse(...)` return:

```typescript
availableSkills: availableSkills.map((s) => ({
  id:          s.id,
  name:        s.name,
  description: s.description
}))
```

---

## How Agents Use This (End-to-End)

1. **Session start**: Agent calls `brain.profile` → receives `availableSkills` (L1: name + description). These are injected into `formattedPrompt` under `## Available Skills`.
2. **Task arrives**: Agent reads the skill descriptions and decides which (if any) is relevant.
3. **Skill activation**: Agent calls `brain.artifact_read` with the skill's `id` → receives full SKILL.md content (L2). Follows the instructions inside.
4. **Discovery**: Agent can also call `brain.skills_available` at any point to get the current L1 list, or `brain.artifact_list` to browse all artifacts (docs, data, skills) with filters.

---

## Execution Order

| # | Step | Files changed |
|---|---|---|
| 1 | DB model | `packages/db/prisma/schema.prisma` |
| 2 | Migration | `infra/migrations/010_artifacts.up.sql`, `.down.sql` |
| 3 | Run `pnpm db:generate` | — |
| 4 | Storage package | `packages/storage/src/index.ts`, `package.json`, `tsconfig.json` |
| 5 | Add to workspace | `pnpm-workspace.yaml` (verify glob covers it) |
| 6 | Artifact service | `services/ingest-service/src/artifact.ts`, export from `src/index.ts` |
| 7 | Contracts | `packages/contracts/src/index.ts` |
| 8 | MCP server deps | `services/mcp-server/package.json` |
| 9 | MCP tools | `services/mcp-server/src/index.ts` |
| 10 | Validate | `pnpm validate` |

---

## Key Design Decisions

- **No triggers array** — `description` IS the trigger (per SKILL.md spec). Agents parse trigger phrases from description naturally.
- **L1/L2 split** — `brain.profile` and `brain.skills_available` always return L1 only (name + description). Agents explicitly call `brain.artifact_read` for L2. This keeps profile payloads lean.
- **Full content in S3, frontmatter in DB** — `parsedMeta` stores only the parsed frontmatter (small, indexed). Full content is fetched from S3 only on `brain.artifact_read`. No duplication.
- **S3-compatible storage** — `STORAGE_ENDPOINT` env var supports MinIO (local dev) and Cloudflare R2 (prod) without code changes.
- **Vectorized artifacts** — text artifacts (markdown, plaintext) are chunked and embedded into `vector_records` with `sourceTable = "artifacts"`. This means `brain.search` and `hybridRetrieve` will return artifact chunks alongside facts/decisions in search results — no separate retrieval path needed.
- **Visibility OR query** — a single Prisma `OR` filter handles all four visibility levels efficiently. No separate ACL table lookups needed for artifact access.
