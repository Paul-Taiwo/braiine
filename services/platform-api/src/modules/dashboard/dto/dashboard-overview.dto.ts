export type ActivityItemDto = {
  id: string;
  eventType: string;
  actorId: string | null;
  agentId: string | null;
  agentName: string | null;
  summary: string;
  at: string;
};

export type ActivityPageDto = {
  items: ActivityItemDto[];
  nextCursor: string | null;
};

export type DashboardOverviewDto = {
  continuityHealth: {
    resumeCallRate: number;
    openCommitments: number;
    staleFacts: number;
  };
  exceptions: Array<{
    id: string;
    type: string;
    message: string;
    at: string;
  }>;
  recentActivity: ActivityPageDto;
  quickActions: Array<{
    label: string;
    count: number;
    href: string;
  }>;
  stats: {
    activeSkills: number;
    sessionsThisWeek: number;
    teamMembers: number;
  };
  onboarding: {
    hasConnectedAgent: boolean;
    hasKnowledge: boolean;
    hasFirstEvent: boolean;
  };
};
