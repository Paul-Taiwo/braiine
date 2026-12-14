import { z } from "zod";

export const ConventionSchema = z.object({ key: z.string(), value: z.string(), source: z.string() });

export const HintSchema = z.object({
  type: z.string(),
  message: z.string(),
  suggestedTool: z.string().optional(),
  suggestedKeys: z.array(z.string()).optional()
});

export const ContextPacketInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  task: z.string(),
  scope: z.object({
    projectId: z.string().optional(),
    channels: z.array(z.string()).default([])
  }).default({ channels: [] }),
  budget: z.object({
    maxTokens: z.number().int().positive().max(32_000),
    mode: z.enum(["balanced", "cheap", "rich"]).default("balanced")
  }).default({ maxTokens: 2000, mode: "balanced" }),
});

export const ContextPacketOutputSchema = z.object({
  packetId: z.string(),
  summary: z.string(),
  conventions: z.array(ConventionSchema).default([]),
  facts: z.array(z.object({ id: z.string(), text: z.string(), source: z.string(), confidence: z.number() })),
  decisions: z.array(z.object({ id: z.string(), text: z.string() })),
  tasks: z.array(z.object({ id: z.string(), text: z.string(), status: z.string() })),
  citations: z.array(z.object({ id: z.string(), ref: z.string() })),
  gaps: z.array(z.string()).default([]),
  relatedEntities: z.array(z.object({
    id: z.string(),
    entityType: z.string(),
    name: z.string(),
    attrs: z.record(z.string(), z.unknown()),
    via: z.string()
  })).default([]),
  truncation: z.object({
    applied: z.boolean(),
    reason: z.string().nullable(),
    estimatedTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().positive(),
    droppedItems: z.number().int().nonnegative()
  }),
  notices: z.array(z.string()).optional()
});

export const SearchInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  query: z.string(),
  scope: z.object({ projectId: z.string().optional(), channels: z.array(z.string()).default([]) }).default({ channels: [] }),
  limit: z.number().int().min(1).max(50).default(10),
});

export const SearchOutputSchema = z.object({
  query: z.string(),
  hits: z.array(
    z.object({
      id: z.string(),
      type: z.enum(["fact", "decision", "task", "event"]),
      revision: z.number().int().positive().optional(),
      text: z.string(),
      score: z.number(),
      citation: z.string()
    }).superRefine((hit, context) => {
      if ((hit.type === "fact" || hit.type === "decision") && hit.revision === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["revision"],
          message: "Revision is required for fact and decision hits" });
      }
    })
  ),
  notices: z.array(z.string()).optional()
});

export const TimelineInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  target: z.string(),
  limit: z.number().int().min(1).max(100).default(30)
});

export const TimelineOutputSchema = z.object({
  target: z.string(),
  events: z.array(
    z.object({
      id: z.string(),
      at: z.string(),
      type: z.string(),
      text: z.string(),
      citation: z.string(),
      actorId: z.string().nullable().optional()
    })
  )
});

export const SharedScopeSchema = z.object({
  scopeType: z.enum(["individual", "org"]),
  scopeId: z.string(),
  projectId: z.string().optional(),
  workflowId: z.string().optional(),
  entityId: z.string().optional()
});

export const MemoryTierSchema = z.enum(["session", "user", "org"]);
export const FactLinkKindSchema = z.enum(["supersedes", "extends", "derives"]);
export const ArtifactTypeSchema = z.enum(["skill", "doc", "data", "template", "persona"]);
export const ArtifactVisibilitySchema = z.enum(["private", "project", "org"]);

export const RetrievalProfileSchema = z.enum(["standard", "deep", "handoff", "audit"]);

export const ResumeStateInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  profile: RetrievalProfileSchema.default("standard")
});

export const ResumeStateOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  stateVersion: z.string(),
  summary: z.string(),
  openCommitments: z.array(z.object({
    id: z.string(),
    citation: z.string().optional(),
    title: z.string(),
    status: z.string(),
    revision: z.number().int().positive().optional(),
    ownerId: z.string().nullable()
  })),
  recentEvents: z.array(z.object({
    id: z.string(),
    eventType: z.string(),
    createdAt: z.string()
  })),
  conventions: z.array(ConventionSchema),
  possibleDuplicates: z.array(z.object({
    id: z.string(), factCitation: z.string(), candidateCitation: z.string(),
    similarity: z.number().min(0).max(1), detectedAt: z.string().datetime({ offset: true })
  })).default([]),
  gaps: z.array(z.string()),
  notices: z.array(z.string()).optional()
});

export const HandoffStateInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  targetActorId: z.string().optional(),
  scope: SharedScopeSchema,
  profile: RetrievalProfileSchema.default("handoff")
});

export const HandoffStateOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  targetActorId: z.string().nullable(),
  scope: SharedScopeSchema,
  handoffVersion: z.string(),
  summary: z.string(),
  brief: z.string().optional(),
  evidenceRefs: z.array(z.string()).default([]),
  continuationGuidance: z.string().optional(),
  openCommitments: z.array(z.object({
    id: z.string(),
    citation: z.string().optional(),
    title: z.string(),
    status: z.string(),
    revision: z.number().int().positive().optional(),
    ownerId: z.string().nullable(),
    dueAt: z.string().nullable()
  })),
  recentDecisions: z.array(z.object({
    id: z.string(),
    revision: z.number().int().positive(),
    citation: z.string().optional(),
    title: z.string(),
    rationale: z.string().nullable(),
    status: z.string()
  })),
  keyFacts: z.array(z.object({
    id: z.string(),
    revision: z.number().int().positive(),
    citation: z.string().optional(),
    key: z.string(),
    valueJson: z.record(z.unknown()),
    confidence: z.number().nullable(),
    storedBy: z.string().nullable()
  })),
  recentActivity: z.array(z.object({
    id: z.string(),
    eventType: z.string(),
    actorId: z.string().nullable(),
    createdAt: z.string()
  })),
  conventions: z.array(ConventionSchema),
  possibleDuplicates: z.array(z.object({
    id: z.string(), factCitation: z.string(), candidateCitation: z.string(),
    similarity: z.number().min(0).max(1), detectedAt: z.string().datetime({ offset: true })
  })).default([]),
  gaps: z.array(z.string())
});

export const StateDiffInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  fromVersion: z.string(),
  toVersion: z.string(),
  profile: RetrievalProfileSchema.default("standard")
});

export const StateDiffOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  fromVersion: z.string(),
  toVersion: z.string(),
  changes: z.array(z.object({ key: z.string(), kind: z.enum(["added", "updated", "removed"]), note: z.string() })),
  hasMore: z.boolean().default(false),
  nextFromVersion: z.string().nullable().default(null)
});

export const EvidenceTraceInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  traceId: z.string(),
  cursor: z.string().optional(),
  profile: RetrievalProfileSchema.default("audit")
});

export const EvidenceTraceOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  traceId: z.string(),
  links: z.array(z.object({ id: z.string(), source: z.string(), kind: z.string() })),
  hasMore: z.boolean().default(false),
  nextCursor: z.string().nullable().default(null)
});

export const CaptureEventInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  eventType: z.string(),
  payload: z.record(z.string(), z.unknown()).default({}),
  provenance: z.record(z.string(), z.unknown()).optional()
});

export const CaptureEventOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  eventId: z.string(),
  accepted: z.boolean()
});

export const GetConventionsInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  category: z.string().optional()
});

export const GetConventionsOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  conventions: z.array(ConventionSchema)
});

export const ProfileInputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  query: z.string().optional()
});

export const ProfileOutputSchema = z.object({
  tenantId: z.string(),
  actorId: z.string(),
  scope: SharedScopeSchema,
  identity: z.array(z.object({ key: z.string(), value: z.record(z.string(), z.unknown()) })),
  activeState: z.object({
    openTasks: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
    recentDecisions: z.array(z.object({ id: z.string(), title: z.string() }))
  }),
  conventions: z.array(ConventionSchema),
  formattedPrompt: z.string(),
  availableSkills: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable()
  })).optional(),
  searchHits: z.array(z.object({
    id: z.string(),
    type: z.enum(["fact", "decision", "task", "event"]),
    text: z.string(),
    score: z.number(),
    citation: z.string()
  })).optional()
});

export type Convention = z.infer<typeof ConventionSchema>;
export type Hint = z.infer<typeof HintSchema>;
// additionalTenantIds is server-derived from JWT claims, never from client input.
export type ContextPacketInput = z.infer<typeof ContextPacketInputSchema> & { additionalTenantIds?: readonly string[] };
export type ContextPacketOutput = z.infer<typeof ContextPacketOutputSchema>;
export type SearchInput = z.infer<typeof SearchInputSchema> & { additionalTenantIds?: readonly string[] };
export type SearchOutput = z.infer<typeof SearchOutputSchema>;
export type TimelineInput = z.infer<typeof TimelineInputSchema>;
export type TimelineOutput = z.infer<typeof TimelineOutputSchema>;
export type SharedScope = z.infer<typeof SharedScopeSchema>;
export type RetrievalProfile = z.infer<typeof RetrievalProfileSchema>;
export type ResumeStateInput = z.infer<typeof ResumeStateInputSchema>;
export type ResumeStateOutput = z.infer<typeof ResumeStateOutputSchema>;
export type HandoffStateInput = z.infer<typeof HandoffStateInputSchema>;
export type HandoffStateOutput = z.infer<typeof HandoffStateOutputSchema>;
export type StateDiffInput = z.infer<typeof StateDiffInputSchema>;
export type StateDiffOutput = z.infer<typeof StateDiffOutputSchema>;
export type EvidenceTraceInput = z.infer<typeof EvidenceTraceInputSchema>;
export type EvidenceTraceOutput = z.infer<typeof EvidenceTraceOutputSchema>;
export type CaptureEventInput = z.infer<typeof CaptureEventInputSchema>;
export type CaptureEventOutput = z.infer<typeof CaptureEventOutputSchema>;
export type GetConventionsInput = z.infer<typeof GetConventionsInputSchema>;
export type GetConventionsOutput = z.infer<typeof GetConventionsOutputSchema>;
export type ProfileInput = z.infer<typeof ProfileInputSchema>;
export type ProfileOutput = z.infer<typeof ProfileOutputSchema>;
