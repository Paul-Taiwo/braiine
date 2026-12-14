export interface ConnectorCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  [k: string]: unknown;
}

export interface RootCandidate {
  externalId: string;
  title: string;
  rootType: string;
  url?: string;
}

export interface SourceUnit {
  externalId: string;
  title: string;
  revision: string;
  parentExternalId: string | null;
  url?: string;
}

export interface NormalizedDocument {
  title: string;
  markdown: string;
  url?: string;
}

export interface SourceChangeEvent {
  externalWorkspaceId: string;
  entityExternalId: string;
}

export interface ConnectorAdapter {
  readonly kind: string;
  readonly requiredEnv?: readonly string[];
  readonly reconcileIntervalMs?: number;
  buildAuthUrl(state: string): string;
  exchangeCode(code: string, query?: Readonly<Record<string, string>>): Promise<{
    credentials: ConnectorCredentials;
    externalWorkspaceId: string;
    externalWorkspaceName: string;
  }>;
  refreshCredentials?(creds: ConnectorCredentials): Promise<ConnectorCredentials>;
  listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]>;
  fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]>;
  fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument>;
  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean;
  parseWebhookEvents(payload: unknown): SourceChangeEvent[];
}
