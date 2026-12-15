import { z } from "zod";

export const KnowledgeItemDtoSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  summary: z.string(),
  scope: z.object({ type: z.string(), id: z.string() }),
  tenantOrigin: z.enum(['personal', 'org']).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  metadata: z.record(z.string(), z.unknown()),
});

export const KnowledgeTaskStatusUpdateSchema = z.object({
  status: z.enum(['open', 'blocked', 'done']),
  expectedRevision: z.number().int().nonnegative(),
  operationId: z.string().min(1),
});

export type KnowledgeTaskStatusUpdate = z.infer<typeof KnowledgeTaskStatusUpdateSchema>;

export const FolderCreateWriteSchema = z.object({
  tenantId: z.string().min(1),
  folderId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  folderKind: z.enum(['skills', 'docs', 'data', 'connector']),
  parentId: z.string().optional(),
  scope: z.object({
    scopeType: z.enum(['individual', 'org', 'project']),
    scopeId: z.string().min(1),
  }),
  operationKey: z.string().min(1).max(255),
});

export type FolderCreateWrite = z.infer<typeof FolderCreateWriteSchema>;

export const FolderUpdateWriteSchema = z.object({
  tenantId: z.string().min(1),
  folderId: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  operationKey: z.string().min(1).max(255),
});

export type FolderUpdateWrite = z.infer<typeof FolderUpdateWriteSchema>;

export const FolderDeleteWriteSchema = z.object({
  tenantId: z.string().min(1),
  folderId: z.string().min(1),
  operationKey: z.string().min(1).max(255),
});

export type FolderDeleteWrite = z.infer<typeof FolderDeleteWriteSchema>;

export const ArtifactReparentWriteSchema = z.object({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  folderId: z.string().min(1).nullable(),
  operationKey: z.string().min(1).max(255),
});

export type ArtifactReparentWrite = z.infer<typeof ArtifactReparentWriteSchema>;

export const ArtifactLifecycleWriteSchema = z.object({
  kind: z.enum(['artifact.archive', 'artifact.restore']),
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  operationKey: z.string().min(1).max(255),
});

export type ArtifactLifecycleWrite = z.infer<typeof ArtifactLifecycleWriteSchema>;

export const ArtifactCreateWriteSchema = z.object({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  artifactType: z.enum(['skill', 'doc', 'data', 'template', 'persona']),
  mimeType: z.string().min(1),
  storageKey: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  visibility: z.enum(['private', 'project', 'org']),
  scope: z.object({
    scopeType: z.enum(['individual', 'project', 'org']),
    scopeId: z.string().min(1),
  }),
  parsedMeta: z.record(z.string(), z.unknown()),
  storedBy: z.string().min(1),
  folderId: z.string().min(1).nullable().optional(),
  path: z.string().nullable().optional(),
  shouldIndex: z.boolean(),
  operationKey: z.string().min(1).max(255),
});

export type ArtifactCreateWrite = z.infer<typeof ArtifactCreateWriteSchema>;

export const ArtifactUpdateWriteSchema = z.object({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  expectedUpdatedAt: z.string().datetime(),
  expectedStorageKey: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  storageKey: z.string().min(1).optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  mimeType: z.string().min(1).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  parsedMeta: z.record(z.string(), z.unknown()).optional(),
  inlineIndex: z.boolean().optional(),
  restoreConnectorVisibility: z.boolean().optional(),
  operationKey: z.string().min(1).max(255),
});

export type ArtifactUpdateWrite = z.infer<typeof ArtifactUpdateWriteSchema>;

export const ArtifactDeleteWriteSchema = z.object({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  operationKey: z.string().min(1).max(255),
});

export type ArtifactDeleteWrite = z.infer<typeof ArtifactDeleteWriteSchema>;

export const SkillImportWriteSchema = z.object({
  tenantId: z.string().min(1),
  rootFolderId: z.string().min(1),
  operationKey: z.string().min(1).max(255),
  sourceUrl: z.string().url(),
  sourceCommitSha: z.string().nullable(),
  scope: z.object({
    scopeType: z.enum(['individual', 'org', 'project']),
    scopeId: z.string().min(1),
  }),
  folders: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().nullable(),
    parentId: z.string().nullable(),
  })).min(1),
  artifacts: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().nullable(),
    folderId: z.string().min(1),
    mimeType: z.string().min(1),
    storageKey: z.string().min(1),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    parsedMeta: z.record(z.string(), z.unknown()),
    shouldIndex: z.boolean(),
  })).min(1).max(200),
});

export type SkillImportWrite = z.infer<typeof SkillImportWriteSchema>;

export const KnowledgeTreeNodeSchema = z.object({
  scope: z.string(),
  scopeId: z.string(),
  type: z.string(),
  count: z.number(),
});

export const KnowledgeTreeDtoSchema = z.object({
  scopes: z.array(z.object({
    scope: z.string(),
    scopeId: z.string(),
    label: z.string(),
    types: z.array(KnowledgeTreeNodeSchema),
  })),
});

export const DashboardOverviewDtoSchema = z.object({
  continuityHealth: z.object({
    resumeCallRate: z.number(),
    openCommitments: z.number(),
    staleFacts: z.number(),
  }),
  exceptions: z.array(z.object({
    id: z.string(),
    type: z.string(),
    message: z.string(),
    at: z.string(),
  })),
  recentActivity: z.array(z.object({
    id: z.string(),
    eventType: z.string(),
    actorId: z.string().nullable(),
    summary: z.string(),
    at: z.string(),
  })),
  quickActions: z.array(z.object({
    label: z.string(),
    count: z.number(),
    href: z.string(),
  })),
  stats: z.object({
    activeSkills: z.number(),
    sessionsThisWeek: z.number(),
    teamMembers: z.number(),
  }),
  onboarding: z.object({
    hasConnectedAgent: z.boolean(),
    hasKnowledge: z.boolean(),
    hasFirstEvent: z.boolean(),
  }),
});

export const SettingsProfileDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  linkedProviders: z.array(z.string()),
});

export const SettingsSubscriptionDtoSchema = z.object({
  plan: z.string().nullable(),
  status: z.string().nullable(),
  usage: z.object({ current: z.number(), limit: z.number().nullable() }).nullable(),
  currentPeriodEnd: z.string().nullable(),
  nextBillingDate: z.string().nullable(),
});

export const SettingsWorkspaceDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  memberCount: z.number(),
  plan: z.string(),
  createdAt: z.string(),
});

export const BillingPlanDtoSchema = z.object({
  plan: z.string().nullable(),
  status: z.string().nullable(),
  trialEndsAt: z.string().nullable().optional(),
  usage: z.object({ current: z.number(), limit: z.number().nullable() }).nullable(),
  currentPeriodEnd: z.string().nullable(),
  nextBillingDate: z.string().nullable(),
  variantId: z.string().nullable(),
});

export const PaginatedResponseSchema = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    total: z.number(),
    page: z.number(),
    limit: z.number(),
  });

export type KnowledgeItemDto = z.infer<typeof KnowledgeItemDtoSchema>;
export type KnowledgeTreeNode = z.infer<typeof KnowledgeTreeNodeSchema>;
export type KnowledgeTreeDto = z.infer<typeof KnowledgeTreeDtoSchema>;
export type DashboardOverviewDto = z.infer<typeof DashboardOverviewDtoSchema>;
export type SettingsProfileDto = z.infer<typeof SettingsProfileDtoSchema>;
export type SettingsSubscriptionDto = z.infer<typeof SettingsSubscriptionDtoSchema>;
export type SettingsWorkspaceDto = z.infer<typeof SettingsWorkspaceDtoSchema>;
export type BillingPlanDto = z.infer<typeof BillingPlanDtoSchema>;
