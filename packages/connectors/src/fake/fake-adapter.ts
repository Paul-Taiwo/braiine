import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";

export interface FakeUnit {
  externalId: string;
  title: string;
  revision: string;
  parentExternalId: string | null;
  markdown: string;
  url?: string;
}

export class FakeAdapter implements ConnectorAdapter {
  readonly kind: string = "fake";
  private fixtures = new Map<string, FakeUnit[]>();
  public webhookValid = true;
  public lastExchangeQuery?: Readonly<Record<string, string>>;

  setFixture(rootExternalId: string, units: FakeUnit[]): void {
    this.fixtures.set(rootExternalId, units);
  }

  buildAuthUrl(state: string): string {
    return `https://fake.example/authorize?state=${state}`;
  }

  async exchangeCode(code: string, query?: Readonly<Record<string, string>>) {
    this.lastExchangeQuery = query;
    return {
      credentials: { accessToken: `fake-token-${code}` },
      externalWorkspaceId: "fake-workspace",
      externalWorkspaceName: "Fake Workspace"
    };
  }

  async listRoots(): Promise<RootCandidate[]> {
    return [...this.fixtures.keys()].map((id) => ({ externalId: id, title: `Root ${id}`, rootType: "page" }));
  }

  async fetchTree(_creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    return (this.fixtures.get(rootExternalId) ?? []).map((u) => ({
      externalId: u.externalId,
      title: u.title,
      revision: u.revision,
      parentExternalId: u.parentExternalId,
      url: u.url
    }));
  }

  async fetchContent(_creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    for (const units of this.fixtures.values()) {
      const found = units.find((u) => u.externalId === unit.externalId);
      if (found) return { title: found.title, markdown: found.markdown, url: found.url };
    }
    throw new Error(`FakeAdapter: unknown unit ${unit.externalId}`);
  }

  verifyWebhook(): boolean {
    return this.webhookValid;
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as { workspaceId?: string; entityId?: string };
    if (!p?.workspaceId || !p?.entityId) return [];
    return [{ externalWorkspaceId: p.workspaceId, entityExternalId: p.entityId }];
  }
}
