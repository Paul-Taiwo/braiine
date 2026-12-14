import { z } from "zod";
import {
  ArtifactTypeSchema,
  ArtifactVisibilitySchema,
  FactLinkKindSchema,
  MemoryTierSchema,
  SharedScopeSchema,
} from "./schemas-mcp.js";

export const ArtifactListInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  type: ArtifactTypeSchema.optional(),
  limit: z.number().int().min(1).max(100).default(50)
});

export const ArtifactListOutputSchema = z.object({
  artifacts: z.array(z.object({
    id: z.string(),
    name: z.string(),
    artifactType: ArtifactTypeSchema,
    description: z.string().nullable(),
    visibility: ArtifactVisibilitySchema,
    sizeBytes: z.number(),
    createdAt: z.string()
  }))
});

export const ArtifactReadInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  artifactId: z.string(),
  scope: SharedScopeSchema
});

export const ArtifactReadOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  artifactType: ArtifactTypeSchema,
  mimeType: z.string(),
  content: z.string(),
  parsedMeta: z.record(z.unknown())
});

export const SkillsAvailableInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema
});

export const SkillsAvailableOutputSchema = z.object({
  skills: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    scopeType: z.string(),
    scopeId: z.string(),
    hasSkillMd: z.boolean()
  }))
});

export const SkillReadInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  skillId: z.string()
});

export const SkillReadOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  frontmatter: z.record(z.unknown()),
  body: z.string(),
  manifest: z.array(z.object({
    artifactId: z.string(),
    path: z.string(),
    sizeBytes: z.number(),
    mimeType: z.string()
  }))
});

export const SkillFileInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  skillId: z.string(),
  path: z.string()
});

export const SkillFileOutputSchema = z.object({
  skillId: z.string(),
  path: z.string(),
  mimeType: z.string(),
  content: z.string()
});

export const FactHistoryInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  factKey: z.string()
});

export const FactHistoryOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  factKey: z.string(),
  history: z.array(z.object({
    id: z.string(),
    revision: z.number().int().positive(),
    key: z.string(),
    valueJson: z.record(z.string(), z.unknown()),
    confidence: z.number().nullable(),
    storedBy: z.string().nullable(),
    sessionRef: z.string().nullable(),
    sourceRef: z.string().nullable(),
    supersedesFactId: z.string().nullable(),
    linkedFactId: z.string().nullable(),
    linkKind: FactLinkKindSchema.nullable(),
    category: z.string().nullable().optional(),
    memoryTier: MemoryTierSchema.nullable().optional(),
    validFrom: z.string().nullable(),
    validUntil: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string()
  }))
});

export const DecisionHistoryInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  decisionId: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(50),
  beforeRevision: z.number().int().positive().optional()
});

export const DecisionHistoryOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  decisionId: z.string(),
  history: z.array(z.object({
    revision: z.number().int().positive(),
    title: z.string(),
    rationale: z.string().nullable(),
    ownerId: z.string().nullable(),
    status: z.string(),
    archivedFromStatus: z.string().nullable(),
    sourceRef: z.string().nullable(),
    projectId: z.string().nullable(),
    storedBy: z.string().nullable(),
    sessionRef: z.string().nullable(),
    capturedAt: z.string().datetime({ offset: true }),
    captureKind: z.enum(["baseline", "write", "delete"])
  })),
  nextBeforeRevision: z.number().int().positive().nullable()
});

export const IngestTextInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  content: z.string().max(32000),
  format: z.enum(["markdown", "plaintext", "transcript"]).default("markdown"),
  sourceRef: z.string().optional()
});

export const IngestTextOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  extracted: z.object({
    facts: z.number().int().nonnegative(),
    decisions: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
    conventions: z.number().int().nonnegative()
  }),
  ids: z.object({
    facts: z.array(z.string()),
    decisions: z.array(z.string()),
    tasks: z.array(z.string())
  })
});

export const FactReadSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  key: z.string(),
  valueJson: z.record(z.string(), z.unknown()),
  confidence: z.number().nullable(),
  sourceRef: z.string().nullable(),
  category: z.string().nullable().optional(),
  memoryTier: MemoryTierSchema.nullable().optional(),
  linkedFactId: z.string().nullable().optional(),
  linkKind: FactLinkKindSchema.nullable().optional(),
  validFrom: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const DecisionReadSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  title: z.string(),
  rationale: z.string().nullable(),
  status: z.string(),
  sourceRef: z.string().nullable(),
  createdAt: z.string()
});

export const TaskReadSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  title: z.string(),
  status: z.string(),
  sourceRef: z.string().nullable(),
  dueAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const McpToolNameSchema = z.enum([
  "brain_context_packet",
  "brain_search",
  "brain_get_timeline",
  "brain_upsert_fact",
  "brain_record_decision",
  "brain_record_task",
  "brain_dismiss_possible_duplicate",
  "brain_feedback",
  "brain_resume_state",
  "brain_handoff_state",
  "brain_state_diff",
  "brain_evidence_trace",
  "brain_capture_event",
  "brain_get_conventions",
  "brain_profile",
  "brain_fact_history",
  "brain_decision_history",
  "brain_ingest_text",
  "brain_artifact_list",
  "brain_artifact_read",
  "brain_skills_available",
  "brain_skill_read",
  "brain_skill_file",
  "brain_upsert_entity",
  "brain_upsert_edge",
  "brain_graph_search",
  "brain_setup_capture"
]);

/**
 * Hosts whose hook surface OneBrain knows how to install into. Antigravity
 * and Goose are intentionally excluded — they don't have shell-level hook
 * systems; they're handled separately via rules / extension files.
 */
export const HookHostSchema = z.enum([
  "claude-code",
  "cursor",
  "codex",
  "gemini-cli",
  "windsurf",
  "factory",
  "kiro",
]);

export const SetupCaptureInputSchema = z.object({
  /** Which AI client the agent is running under. */
  host: HookHostSchema,
  /** Optional human-readable label that shows up in the dashboard alongside the issued token. */
  deviceLabel: z.string().min(1).max(120).optional(),
});

export const SetupCaptureOutputSchema = z.object({
  /**
   * Long-lived opaque bearer token (`obh_*`). The hook script puts this
   * verbatim in the `Authorization: Bearer` header. Stored on the server
   * as a SHA-256 hash and never retrievable again — if it's lost, the
   * user must re-run setup. Lives until the user revokes it from the
   * dashboard.
   */
  hookToken: z.string(),
  /** First 12 chars of the token — safe to display in the dashboard. */
  hookTokenPrefix: z.string(),
  /** Public URL of the MCP endpoint the hook should POST to. */
  mcpUrl: z.string().url(),
  /** Bash script source — write this to disk and chmod +x. */
  hookScript: z.string(),
  /** Suggested absolute install path for the hook script (with $HOME expanded by the agent). */
  hookScriptPath: z.string(),
  /** Suggested absolute install path for the credentials file. */
  credentialsPath: z.string(),
  /**
   * Host-specific config to merge into the user's local config file. The
   * agent applies this with its existing file-edit tools.
   */
  hostConfig: z.object({
    /** Where the host expects its config — e.g. ~/.claude/settings.json. */
    path: z.string(),
    /** "merge" — deep-merge JSON; "append" — append to TOML / lines; "write" — overwrite. */
    action: z.enum(["merge", "append", "write"]),
    /** The patch content as a string (JSON / TOML / raw text per `action`). */
    content: z.string(),
    /** Plain-language note the agent should show the user before editing. */
    instructions: z.string(),
  }),
  /**
   * True if this call rotated a previously-issued token for the same
   * (user, tenant, host). False on first-time setup. The old token is
   * invalidated immediately, so any other machine using it stops working.
   */
  replacedExisting: z.boolean(),
});

export type HookHost = z.infer<typeof HookHostSchema>;
export type SetupCaptureInput = z.infer<typeof SetupCaptureInputSchema>;
export type SetupCaptureOutput = z.infer<typeof SetupCaptureOutputSchema>;

export const MemoryEventWriteSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  eventType: z.string(),
  actorId: z.string().optional(),
  sourceType: z.string().optional(),
  sourceRef: z.string().optional(),
  scope: SharedScopeSchema.optional(),
  payloadJson: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string()
});

export const CodeEntityTypeSchema = z.enum(["file", "function", "pr", "adr", "package", "service"]);

export const EntityWriteSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  entityType: CodeEntityTypeSchema,
  name: z.string().min(1),
  attrs: z.record(z.string(), z.unknown()).default({}),
  scope: SharedScopeSchema.optional()
});

export const EdgeKindSchema = z.enum([
  "affects", "closes", "derived_from", "mentions",
  "modifies", "calls", "imports", "supersedes", "related_to"
]);

export const EdgeWriteSchema = z.object({
  id: z.string().optional(),
  tenantId: z.string(),
  fromId: z.string(),
  fromType: z.string(),
  toId: z.string(),
  toType: z.string(),
  edgeKind: EdgeKindSchema,
  weight: z.number().min(0).max(1).default(1.0),
  meta: z.record(z.string(), z.unknown()).default({})
});

export const GraphSearchInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  query: z.string(),
  scope: z.object({ projectId: z.string().optional(), channels: z.array(z.string()).default([]) }).default({ channels: [] }),
  depth: z.number().int().min(1).max(4).default(2),
  edgeKinds: z.array(EdgeKindSchema).optional(),
  limit: z.number().int().min(1).max(50).default(10)
});

export const FactWriteSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  operationId: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  key: z.string(),
  valueJson: z.record(z.string(), z.unknown()),
  confidence: z.number().min(0).max(1).optional(),
  sourceRef: z.string().optional(),
  supersedesFactId: z.string().optional(),
  linkedFactId: z.string().optional(),
  linkKind: FactLinkKindSchema.optional(),
  category: z.string().max(64).optional(),
  memoryTier: MemoryTierSchema.optional(),
  validFrom: z.string().datetime({ offset: true }).optional(),
  validUntil: z.string().datetime({ offset: true }).optional(),
  conflictStrategy: z.enum(["auto", "always_insert", "skip_if_similar"]).optional(),
  storedBy: z.string().optional(),
  sessionRef: z.string().optional(),
  agentId: z.string().optional(), // AI tool identity from JWT client_id — do not set manually
  scope: SharedScopeSchema.optional()
});

export const DecisionWriteSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  operationId: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  title: z.string(),
  rationale: z.string().optional(),
  ownerId: z.string().optional(),
  status: z.string().default("open"),
  sourceRef: z.string().optional(),
  storedBy: z.string().optional(),
  sessionRef: z.string().optional(),
  scope: SharedScopeSchema.optional()
});

export const TaskWriteSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  operationId: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  title: z.string(),
  assigneeId: z.string().optional(),
  status: z.string().default("open"),
  dueAt: z.string().datetime({ offset: true }).optional(),
  sourceRef: z.string().optional(),
  storedBy: z.string().optional(),
  sessionRef: z.string().optional(),
  scope: SharedScopeSchema.optional()
});

export const FeedbackInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  packetId: z.string(),
  rating: z.number().int().min(1).max(5),
  note: z.string().optional()
});

export const MemoryEventQuerySchema = z.object({
  tenantId: z.string(),
  eventType: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().datetime({ offset: true }).optional()
});

export const MemoryEventReadSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  eventType: z.string(),
  actorId: z.string().nullable(),
  sourceType: z.string().nullable(),
  sourceRef: z.string().nullable(),
  scope: SharedScopeSchema.optional(),
  payloadJson: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string(),
  createdAt: z.string().datetime({ offset: true }),
  projectedAt: z.string().datetime({ offset: true }).nullable().optional()
});

export const McpToolRequestSchema = z.object({
  tool: McpToolNameSchema,
  input: z.unknown()
});

export const McpToolResponseSchema = z.object({
  tool: McpToolNameSchema,
  output: z.unknown()
});

export type ArtifactListInput = z.infer<typeof ArtifactListInputSchema>;
export type ArtifactListOutput = z.infer<typeof ArtifactListOutputSchema>;
export type ArtifactReadInput = z.infer<typeof ArtifactReadInputSchema>;
export type ArtifactReadOutput = z.infer<typeof ArtifactReadOutputSchema>;
export type SkillsAvailableInput = z.infer<typeof SkillsAvailableInputSchema>;
export type SkillsAvailableOutput = z.infer<typeof SkillsAvailableOutputSchema>;
export type FactHistoryInput = z.infer<typeof FactHistoryInputSchema>;
export type FactHistoryOutput = z.infer<typeof FactHistoryOutputSchema>;
export type DecisionHistoryInput = z.infer<typeof DecisionHistoryInputSchema>;
export type DecisionHistoryOutput = z.infer<typeof DecisionHistoryOutputSchema>;
export type IngestTextInput = z.infer<typeof IngestTextInputSchema>;
export type IngestTextOutput = z.infer<typeof IngestTextOutputSchema>;
export type FactRead = z.infer<typeof FactReadSchema>;
export type DecisionRead = z.infer<typeof DecisionReadSchema>;
export type TaskRead = z.infer<typeof TaskReadSchema>;
export type McpToolName = z.infer<typeof McpToolNameSchema>;
export type McpToolRequest = z.infer<typeof McpToolRequestSchema>;
export type McpToolResponse = z.infer<typeof McpToolResponseSchema>;
export type MemoryEventWrite = z.infer<typeof MemoryEventWriteSchema>;
export type CodeEntityType = z.infer<typeof CodeEntityTypeSchema>;
export type EdgeKind = z.infer<typeof EdgeKindSchema>;
export type FactWrite = z.infer<typeof FactWriteSchema>;
export type DecisionWrite = z.infer<typeof DecisionWriteSchema>;
export type TaskWrite = z.infer<typeof TaskWriteSchema>;
export type FeedbackInput = z.infer<typeof FeedbackInputSchema>;
export type MemoryEventQuery = z.infer<typeof MemoryEventQuerySchema>;
export type MemoryEventRead = z.infer<typeof MemoryEventReadSchema>;
