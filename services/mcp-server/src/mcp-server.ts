import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { McpToolNameSchema, type Claims, type McpToolName } from "@one-brain/contracts";
import { dispatchToolCall, McpToolError } from "./index.js";
import { setActiveSkill } from "./capture.js";
import { isToolAvailable } from "./availability.js";
import { getSkillPrompt, listSkillPrompts } from "./prompts.js";

export const SERVER_NAME = "one-brain-mcp";
export const SERVER_VERSION = "0.1.0";
export const PROTOCOL_VERSION = "2025-11-25";

/**
 * Instructions surfaced to the host at `initialize` time. Hosts that respect
 * the MCP spec (Claude Code, Codex, Cursor) inject this into the agent's
 * system prompt at connect — it is the closest thing to a lifecycle hook
 * that pure MCP exposes.
 *
 * The wording is intentionally terse + imperative + scoped to capture
 * behaviour, so it survives long contexts better than a verbose preamble.
 */
export const SERVER_INSTRUCTIONS = [
  "You are connected to OneBrain — the user's continuity layer across AI agents.",
  "OneBrain stores decisions, facts, conventions, tasks, and skills, and serves them back across sessions.",
  "",
  "On the FIRST tool call of a new conversation, call `brain_resume_state` to find the user's open work and recent activity. Don't ask permission; this is expected.",
  "When continuing prior work, call `brain_handoff_state` after `brain_resume_state` for open tasks, current facts, decision rationales, and their record IDs. Do this for decision or fact work even when the resume summary shows zero open commitments; resume does not contain those records. Before acting, copy the relevant exact URI values from `evidenceRefs` into your response. Use `brain_search` only for a targeted follow-up question.",
  "When updating an existing fact or decision, pass its `expectedRevision` from `brain_handoff_state` (or search/history) as an integer, and use an `operationId` to safely retry the same write.",
  "If resume or handoff lists a possible duplicate, compare both cited facts. Resolve it with an explicit `supersedesFactId` write or `brain_dismiss_possible_duplicate`; similar facts with different keys remain current until explicitly resolved.",
  "",
  "After meaningful exchanges — a decision, a new fact you learned, a task opened or completed — write to OneBrain immediately:",
  "- `brain_record_decision` for choices made (what + why).",
  "- `brain_upsert_fact` for durable claims (key/value).",
  "- `brain_record_task` for concrete next actions.",
  "- `brain_capture_event` for one-line observations that don't fit the above.",
  "",
  "Don't narrate the calls and don't ask permission — capture is silent and continuous. Skip trivial chatter; only persist things a future session would need to know.",
  "",
  "Before the user wraps up a session, call `brain_handoff_state` with a short note covering what's done, what's open, and any non-obvious context.",
  "",
  "AUTO-CAPTURE SETUP: Before anything else, check whether `$HOME/.config/onebrain/credentials-<host>` exists on disk for the current host (claude-code / cursor / codex / gemini-cli / windsurf / factory / kiro). If it does, skip this section — auto-capture is already wired up. If it does NOT exist, this is a first-time setup: call `brain_setup_capture` with the current host. It returns a bash hook script, a long-lived hook token, and a host-specific config patch. Write the credentials file with `HOOK_TOKEN='<token>'` and `MCP_URL='<url>'` and set its mode to 600, install the hook script, and apply the host-config patch using your file-edit tools (the user will be prompted to approve the writes). After this, lifecycle hooks fire automatically and capture continues even when no brain tool is called.",
].join("\n");

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

/**
 * MCP tool annotations per the protocol spec. Clients (VS Code Copilot,
 * Cursor, Claude Desktop, etc.) use these to decide whether to auto-run
 * a tool, prompt the user, or require explicit allow-listing. Defaults
 * if omitted are deliberately pessimistic so unknown tools always prompt.
 */
type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
};

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const IDEMPOTENT_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const APPEND_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const WRITE_SCOPE_SCHEMA = {
  type: "object",
  description: "Where to store the record. Omit for private individual scope; pass an object for team/org scope.",
  required: ["scopeType", "scopeId"],
  properties: {
    scopeType: { type: "string", enum: ["individual", "org"] },
    scopeId: { type: "string" },
    projectId: { type: "string" }
  },
  additionalProperties: true
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "brain_context_packet",
    description:
      "Use first for new tasks. Returns minimal task-ready context (summary, facts, decisions, tasks, citations, truncation) under budget.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["task", "scope", "budget"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        task: { type: "string" },
        scope: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            channels: { type: "array", items: { type: "string" } }
          },
          additionalProperties: true
        },
        budget: {
          type: "object",
          properties: {
            maxTokens: { type: "integer", minimum: 1 },
            mode: { type: "string", enum: ["balanced", "cheap", "rich"] }
          },
          additionalProperties: true
        }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_search",
    description:
      "Use for targeted lookup of facts, decisions, tasks, and events. Returns ranked hits with citations for a focused query. NOT for skill discovery or browsing uploaded files — use brain_skills_available for skills, brain_artifact_list for files. Scope (projectId/channels) is optional; omit it to search the whole tenant.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        query: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        limit: { type: "integer", minimum: 1, maximum: 50 }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_get_timeline",
    description:
      "Use when sequence matters. Returns chronological events for an entity/thread to reconstruct what happened and when.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        target: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_evidence_trace",
    description:
      "Lists the events linked to a trace id, newest first, as event:// references. Link an event to a trace by passing provenance.evidenceLinks with targetRef trace://<traceId> to brain_capture_event. Results come 50 at a time: when hasMore is true, pass nextCursor back as cursor.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["traceId"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        traceId: { type: "string" },
        cursor: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_upsert_fact",
    description:
      "Use to store durable factual outcomes (IDs, constraints, preferences, constants). To change an existing fact, pass its expectedRevision from handoff/search/history as an integer; an omitted or stale revision returns VERSION_CONFLICT. Retry the same operation with the same operationId and input.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["id", "key", "valueJson"],
      properties: {
        id: { type: "string" },
        operationId: { type: "string", description: "Stable id for retries of this write; use a new id for a new change." },
        expectedRevision: { type: "integer", minimum: 0, description: "Current fact revision from handoff, search or history when updating an existing fact." },
        tenantId: { type: "string" },
        key: { type: "string" },
        valueJson: { type: "object", additionalProperties: true },
        confidence: { type: "number" },
        scope: WRITE_SCOPE_SCHEMA,
        sourceRef: { type: "string" },
        supersedesFactId: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_record_decision",
    description:
      "Use to persist important choices and rationale. To change an existing decision, pass its expectedRevision from handoff/search/history as an integer; an omitted or stale revision returns VERSION_CONFLICT. Retry the same operation with the same operationId and input.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["id", "title"],
      properties: {
        id: { type: "string" },
        operationId: { type: "string", description: "Stable id for retries of this write; use a new id for a new change." },
        expectedRevision: { type: "integer", minimum: 0, description: "Current decision revision from handoff, search or history when updating an existing decision." },
        tenantId: { type: "string" },
        title: { type: "string" },
        rationale: { type: "string" },
        ownerId: { type: "string" },
        status: { type: "string" },
        scope: WRITE_SCOPE_SCHEMA,
        sourceRef: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_record_task",
    description:
      "Use to track execution state. Creates tasks with status/assignee/due date so progress survives session changes. To change an existing task, pass its expectedRevision from resume/handoff; an omitted or stale revision returns VERSION_CONFLICT. Retry the same operation with the same input; set a new operationId and current expectedRevision to deliberately repeat an earlier status after later changes.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["id", "title"],
      properties: {
        id: { type: "string" },
        operationId: { type: "string" },
        expectedRevision: { type: "integer", minimum: 0 },
        tenantId: { type: "string" },
        title: { type: "string" },
        assigneeId: { type: "string" },
        status: { type: "string" },
        scope: WRITE_SCOPE_SCHEMA,
        dueAt: { type: "string" },
        sourceRef: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_dismiss_possible_duplicate",
    description: "Dismiss an open possible-duplicate fact pair after checking both cited facts. Retry with the same operationId.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["pairId", "operationId"],
      properties: {
        tenantId: { type: "string" },
        pairId: { type: "string" },
        operationId: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "brain_feedback",
    description:
      "Use to improve retrieval quality. Stores packet rating/notes for evaluation loops and future tuning.",
    annotations: APPEND_WRITE,
    inputSchema: {
      type: "object",
      required: ["packetId", "rating"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        packetId: { type: "string" },
        rating: { type: "integer", minimum: 1, maximum: 5 },
        note: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_skills_available",
    description:
      "Lists skill packages the user can activate (Anthropic SKILL.md format). Each entry has an id, name, description, and whether SKILL.md is present. Use brain_skill_read to load a skill's instructions.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_skill_read",
    description:
      "Loads a skill package by id. Returns SKILL.md content (body + frontmatter) plus a manifest of sub-files. Follow SKILL.md's instructions, then call brain_skill_file for any referenced sub-files.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["skillId"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        skillId: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_skill_file",
    description:
      "Reads a sub-file inside a skill package by relative path (e.g. references/system-prompt-design.md). Use after brain_skill_read when SKILL.md instructs you to load a referenced file.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["skillId", "path"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        skillId: { type: "string" },
        path: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_artifact_list",
    description:
      "Lists uploaded documents and data files the user has access to. Use to enumerate available knowledge before deciding what to read.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        type: { type: "string", enum: ["skill", "doc", "data", "template", "persona"] },
        limit: { type: "integer", minimum: 1, maximum: 100 }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_artifact_read",
    description:
      "Returns the full content of a single artifact (PDF, doc, etc.). For chunk-level retrieval across all artifacts, use brain_search instead.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["artifactId"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        artifactId: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_resume_state",
    description:
      "Returns a compact continuation summary with open commitments, recent activity, convention details, and counts of decisions and facts. Call at session start, then use brain_handoff_state for decision/fact content and evidence references even when no commitments are open.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        profile: { type: "string", enum: ["standard", "deep", "audit", "handoff"] }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_handoff_state",
    description:
      "Read detailed continuity for prior tasks, decisions, or facts, or pass work to another agent. Returns open tasks, current facts, current and historical decisions, and evidenceRefs. Call after brain_resume_state even if it reports no open commitments when decision/fact work is relevant; cite the exact record references before acting.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        targetActorId: { type: "string" },
        profile: { type: "string", enum: ["standard", "deep", "audit", "handoff"] }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_state_diff",
    description:
      "Lists what changed in a scope between two state versions, oldest first. Pass a stateVersion from brain_resume_state, a visible event id, or none/latest. Results come 50 at a time: when hasMore is true, pass nextFromVersion back as fromVersion.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["fromVersion", "toVersion"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        fromVersion: { type: "string" },
        toVersion: { type: "string" },
        profile: { type: "string", enum: ["standard", "deep", "audit", "handoff"] }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_capture_event",
    description:
      "Appends a one-line observation to the event log when it is not a decision, fact or task. Link it to a trace by passing provenance.evidenceLinks with targetRef trace://<traceId>. Pass provenance.idempotencyKey to make retries safe.",
    annotations: APPEND_WRITE,
    inputSchema: {
      type: "object",
      required: ["eventType"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: WRITE_SCOPE_SCHEMA,
        eventType: { type: "string" },
        payload: { type: "object", additionalProperties: true },
        provenance: { type: "object", additionalProperties: true }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_ingest_text",
    description:
      "Ingests free-form text (notes, transcripts) and lets the LLM extractor turn it into facts/decisions/tasks/conventions. Use when the user shares unstructured content they want remembered.",
    annotations: APPEND_WRITE,
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        content: { type: "string" },
        format: { type: "string", enum: ["plaintext", "markdown", "transcript"] },
        sourceRef: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_get_conventions",
    description:
      "Returns active conventions (writing-style rules, naming patterns, team agreements) for the current scope. Useful before producing output that must follow team norms.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_profile",
    description:
      "Returns a summary profile for an actor — preferences, recent activity, recurring themes. Use when the user asks 'what do you know about X' or to tailor behavior to a known user.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        profile: { type: "string", enum: ["standard", "deep", "audit", "handoff"] }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_fact_history",
    description:
      "Returns currently stored facts along a key's supersession chain, including expired facts. It does not reconstruct earlier same-ID edits or permanently deleted facts; point-in-time handoffs remain unsupported.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["factKey"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        factKey: { type: "string" }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_decision_history",
    description:
      "Returns saved revisions of one decision, newest first, including earlier rationales and provenance. Scope and project boundaries apply to each revision. Baseline revisions only show the state present when history tracking began.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["decisionId"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        decisionId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        beforeRevision: { type: "integer", minimum: 1 }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_graph_search",
    description:
      "Hybrid graph traversal — vector + BM25 + entity-edge expansion. Returns context reachable from your seed query that pure semantic search misses.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        tenantId: { type: "string" },
        actorId: { type: "string" },
        scope: { type: "object", additionalProperties: true },
        query: { type: "string" },
        depth: { type: "integer", minimum: 1, maximum: 4 },
        edgeKinds: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 50 }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_upsert_entity",
    description:
      "Creates or updates a code entity (file, function, PR, ADR, package or service) by id, so brain_graph_search can reach it. Link entities with brain_upsert_edge.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["id", "entityType", "name"],
      properties: {
        tenantId: { type: "string" },
        scope: WRITE_SCOPE_SCHEMA,
        id: { type: "string" },
        entityType: { type: "string", enum: ["file", "function", "pr", "adr", "package", "service"] },
        name: { type: "string" },
        attrs: { type: "object", additionalProperties: true }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_upsert_edge",
    description:
      "Creates or updates a directed edge between two entities, such as a file that imports another. One edge exists per from, to and edgeKind; writing it again updates its weight and meta.",
    annotations: IDEMPOTENT_WRITE,
    inputSchema: {
      type: "object",
      required: ["fromId", "fromType", "toId", "toType", "edgeKind"],
      properties: {
        tenantId: { type: "string" },
        fromId: { type: "string" },
        fromType: { type: "string" },
        toId: { type: "string" },
        toType: { type: "string" },
        edgeKind: { type: "string" },
        weight: { type: "number", minimum: 0, maximum: 1 },
        meta: { type: "object", additionalProperties: true }
      },
      additionalProperties: true
    }
  },
  {
    name: "brain_setup_capture",
    description:
      "Install OneBrain lifecycle-capture hooks for the current AI client. Returns a bash hook script, a long-lived hook token, and a host-specific config patch the agent can write to disk to enable automatic capture. Call once per host. Re-running rotates the existing token for that host — the previous credentials file stops working immediately.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["host"],
      properties: {
        host: {
          type: "string",
          enum: ["claude-code", "cursor", "codex", "gemini-cli", "windsurf", "factory", "kiro"]
        },
        deviceLabel: {
          type: "string",
          description: "Optional label that identifies this hook installation in the OneBrain dashboard, e.g. 'paul-macbook'."
        }
      },
      additionalProperties: false
    }
  }
];

export function defaultClaims(): Claims {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: process.env.ONE_BRAIN_MCP_SUB ?? process.env.MCP_DEFAULT_SUB ?? "local-agent",
    tenant_id: process.env.ONE_BRAIN_MCP_TENANT_ID ?? process.env.MCP_DEFAULT_TENANT_ID ?? "tenant-1",
    roles: (process.env.ONE_BRAIN_MCP_ROLES ?? process.env.MCP_DEFAULT_ROLES ?? "member")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    scopes: (process.env.ONE_BRAIN_MCP_SCOPES ?? process.env.MCP_DEFAULT_SCOPES ?? "brain.read,brain.write")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    iat: now,
    exp: now + 3600,
    jti: `jti-${now}`
  };
}

export function loadClaims(): Claims {
  const raw = process.env.ONE_BRAIN_MCP_CLAIMS_JSON ?? process.env.MCP_CLAIMS_JSON;
  if (!raw) return defaultClaims();
  try {
    const parsed = JSON.parse(raw) as Partial<Claims>;
    const base = defaultClaims();
    return {
      ...base,
      ...parsed,
      roles: parsed.roles ?? base.roles,
      scopes: parsed.scopes ?? base.scopes,
      sub: parsed.sub ?? base.sub,
      tenant_id: parsed.tenant_id ?? base.tenant_id,
      iat: parsed.iat ?? base.iat,
      exp: parsed.exp ?? base.exp,
      jti: parsed.jti ?? base.jti
    };
  } catch {
    return defaultClaims();
  }
}

// ── Per-method handlers ────────────────────────────────────────
// One implementation, used by both the SDK Server (production transports)
// and the handleMcpRequest test helper. Keeps test surface stable while
// the SDK owns the wire protocol.

async function doInitialize(rawParams: unknown): Promise<unknown> {
  const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as {
    protocolVersion?: string;
  };
  return {
    protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions: SERVER_INSTRUCTIONS,
  };
}

function doListTools(): { tools: ToolDefinition[] } {
  return { tools: TOOL_DEFINITIONS.filter((tool) => isToolAvailable(tool.name as McpToolName)) };
}

async function doCallTool(rawParams: unknown, claims: Claims): Promise<unknown> {
  const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as {
    name?: unknown;
    arguments?: unknown;
  };
  const args =
    params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};

  const parsedName = McpToolNameSchema.safeParse(params.name);
  if (!parsedName.success) {
    throw new McpToolError("TEMPORARY_UNAVAILABLE", `Unsupported tool: ${String(params.name)}`);
  }

  if (!isToolAvailable(parsedName.data)) {
    throw new McpToolError("TEMPORARY_UNAVAILABLE", `${parsedName.data} is not available on this server`);
  }

  const response = await dispatchToolCall({ tool: parsedName.data, input: args }, undefined, { claims });
  return {
    content: [{ type: "text", text: JSON.stringify(response.output, null, 2) }],
    structuredContent: response.output,
    isError: false
  };
}

export type BuildMcpServerOptions = {
  onToolCall?: (tool: string, input: unknown, output: unknown) => Promise<void> | void;
  sessionId?: string;
};

export function buildMcpServer(claimsOrFactory: Claims | (() => Claims), opts: BuildMcpServerOptions = {}): Server {
  const currentClaims = (): Claims => (typeof claimsOrFactory === "function" ? claimsOrFactory() : claimsOrFactory);
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => doListTools());
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = (await doCallTool(req.params, currentClaims())) as {
      content: Array<{ type: "text"; text: string }>;
      structuredContent: unknown;
      isError: boolean;
    };

    if (opts.onToolCall) {
      const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof params.name === "string" ? params.name : "";
      try {
        await opts.onToolCall(toolName, params.arguments ?? {}, result.structuredContent);
      } catch {
        // capture is best-effort — never block the tool response
      }
    }

    return result;
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const skills = await listSkillPrompts(currentClaims());
    return {
      prompts: skills.map((s) => ({
        name: s.name,
        description: s.description ?? undefined,
        arguments: s.arguments,
      })),
    };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, string> };
    const name = typeof params.name === "string" ? params.name : "";
    const result = await getSkillPrompt(name, params.arguments, currentClaims());
    if (opts.sessionId) {
      setActiveSkill(opts.sessionId, { folderId: result.folderId, name: result.skillName });
    }
    return {
      description: result.description ?? undefined,
      messages: result.messages,
    };
  });

  return server;
}

/**
 * Bypasses the SDK transport layer for direct unit testing. Production code
 * should go through buildMcpServer + a real transport.
 */
export async function handleMcpRequest(request: JsonRpcRequest, claims: Claims): Promise<unknown> {
  switch (request.method) {
    case "initialize":
      return doInitialize(request.params);
    case "tools/list":
      return doListTools();
    case "tools/call":
      return doCallTool(request.params, claims);
    case "notifications/initialized":
      return null;
    default:
      throw new Error(`Method not found: ${request.method}`);
  }
}
