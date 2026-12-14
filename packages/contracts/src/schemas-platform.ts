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
