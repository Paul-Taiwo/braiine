import { createHmac, timingSafeEqual } from "node:crypto";
import { ConnectorAuthError, TOKEN_REQUEST_TIMEOUT_MS } from "../registry.js";
import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";
import { linearQuery } from "./client.js";

const TOKEN_URL = "https://api.linear.app/oauth/token";
const WEBHOOK_TOLERANCE_MS = 60_000;
const ISSUE_PREFIX = "issue:";
const DOCUMENT_PREFIX = "document:";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface LinearTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
}

interface Connection<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

interface LinearUnitNode {
  id: string;
  title: string;
  updatedAt: string;
  url: string;
}

interface LinearIssueNode extends LinearUnitNode {
  identifier: string;
}

interface LinearIssue {
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number;
  priorityLabel: string;
  state: { name: string };
  assignee: { name: string } | null;
  labels: { nodes: { name: string }[] };
  project: { name: string } | null;
}

interface LinearDocument {
  title: string;
  content: string | null;
  url: string;
}

const ORGANIZATION_QUERY = `query Organization { organization { id name } }`;

const TEAMS_QUERY = `query Teams($after: String) {
  teams(first: 100, after: $after) { nodes { id name key } pageInfo { hasNextPage endCursor } }
}`;

const TEAM_ISSUES_QUERY = `query TeamIssues($teamId: String!, $after: String) {
  team(id: $teamId) {
    issues(first: 100, after: $after, includeArchived: false) {
      nodes { id identifier title updatedAt url }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const TEAM_DOCUMENTS_QUERY = `query TeamDocuments($teamId: ID!, $after: String) {
  documents(first: 100, after: $after, filter: { or: [
    { project: { accessibleTeams: { some: { id: { eq: $teamId } } } } },
    { team: { id: { eq: $teamId } } }
  ] }) {
    nodes { id title updatedAt url }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ISSUE_QUERY = `query Issue($id: String!) {
  issue(id: $id) {
    identifier title description url priority priorityLabel
    state { name } assignee { name } labels { nodes { name } } project { name }
  }
}`;

const DOCUMENT_QUERY = `query Document($id: String!) { document(id: $id) { title content url } }`;

async function paginate<T>(fetchPage: (after: string | undefined) => Promise<Connection<T>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    items.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? (page.pageInfo.endCursor ?? undefined) : undefined;
  } while (cursor);
  return items;
}

function toCredentials(data: LinearTokenResponse, previousRefreshToken?: string): ConnectorCredentials {
  const refreshToken = data.refresh_token ?? previousRefreshToken;
  return {
    accessToken: data.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(data.expires_in ? { expiresAt: Date.now() + data.expires_in * 1000 } : {})
  };
}

function requestToken(params: Record<string, string>): Promise<Response> {
  return fetch(TOKEN_URL, {
    method: "POST",
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, client_id: env("LINEAR_CLIENT_ID"), client_secret: env("LINEAR_CLIENT_SECRET") })
  });
}

function issueMarkdown(issue: LinearIssue): string {
  const fields = [
    ["Status", issue.state.name],
    ["Assignee", issue.assignee?.name],
    ["Priority", issue.priority > 0 ? issue.priorityLabel : undefined],
    ["Labels", issue.labels.nodes.map((l) => l.name).join(", ")],
    ["Project", issue.project?.name]
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `- ${label}: ${value}`);
  return [`# ${issue.identifier} ${issue.title}`, fields.join("\n"), issue.description ?? ""]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

export class LinearAdapter implements ConnectorAdapter {
  readonly kind = "linear";
  readonly requiredEnv = [
    "LINEAR_CLIENT_ID",
    "LINEAR_CLIENT_SECRET",
    "LINEAR_REDIRECT_URI",
    "LINEAR_WEBHOOK_SECRET"
  ] as const;

  buildAuthUrl(state: string): string {
    const url = new URL("https://linear.app/oauth/authorize");
    url.searchParams.set("client_id", env("LINEAR_CLIENT_ID"));
    url.searchParams.set("redirect_uri", env("LINEAR_REDIRECT_URI"));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "read");
    url.searchParams.set("state", state);
    url.searchParams.set("prompt", "consent");
    return url.toString();
  }

  async exchangeCode(code: string) {
    const res = await requestToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: env("LINEAR_REDIRECT_URI")
    });
    if (!res.ok) {
      throw new Error(`Linear OAuth exchange failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const credentials = toCredentials((await res.json()) as LinearTokenResponse);
    const { organization } = await linearQuery<{ organization: { id: string; name: string } }>(
      "organization",
      ORGANIZATION_QUERY,
      {},
      credentials.accessToken
    );
    return { credentials, externalWorkspaceId: organization.id, externalWorkspaceName: organization.name };
  }

  async refreshCredentials(creds: ConnectorCredentials): Promise<ConnectorCredentials> {
    if (!creds.refreshToken) throw new ConnectorAuthError("Linear connection has no refresh token");
    const res = await requestToken({ grant_type: "refresh_token", refresh_token: creds.refreshToken });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      const message = `Linear OAuth refresh failed (${res.status}): ${text}`;
      if (res.status === 400 || res.status === 401 || text.includes("invalid_grant")) {
        throw new ConnectorAuthError(message);
      }
      throw new Error(message);
    }
    return toCredentials((await res.json()) as LinearTokenResponse, creds.refreshToken);
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const teams = await paginate(async (after) => {
      const data = await linearQuery<{ teams: Connection<{ id: string; name: string; key: string }> }>(
        "teams",
        TEAMS_QUERY,
        { after },
        creds.accessToken
      );
      return data.teams;
    });
    return teams.map((team) => ({ externalId: team.id, title: team.name, rootType: "team" }));
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const issues = await paginate(async (after) => {
      const data = await linearQuery<{ team: { issues: Connection<LinearIssueNode> } }>(
        "team issues",
        TEAM_ISSUES_QUERY,
        { teamId: rootExternalId, after },
        creds.accessToken
      );
      return data.team.issues;
    });
    const documents = await paginate(async (after) => {
      const data = await linearQuery<{ documents: Connection<LinearUnitNode> }>(
        "team documents",
        TEAM_DOCUMENTS_QUERY,
        { teamId: rootExternalId, after },
        creds.accessToken
      );
      return data.documents;
    });
    return [
      ...issues.map((issue) => ({
        externalId: `${ISSUE_PREFIX}${issue.id}`,
        title: `${issue.identifier} ${issue.title}`,
        revision: issue.updatedAt,
        parentExternalId: null,
        url: issue.url
      })),
      ...documents.map((doc) => ({
        externalId: `${DOCUMENT_PREFIX}${doc.id}`,
        title: doc.title,
        revision: doc.updatedAt,
        parentExternalId: null,
        url: doc.url
      }))
    ];
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    if (unit.externalId.startsWith(ISSUE_PREFIX)) {
      const { issue } = await linearQuery<{ issue: LinearIssue }>(
        "issue",
        ISSUE_QUERY,
        { id: unit.externalId.slice(ISSUE_PREFIX.length) },
        creds.accessToken
      );
      return { title: unit.title, markdown: issueMarkdown(issue), url: issue.url };
    }
    if (unit.externalId.startsWith(DOCUMENT_PREFIX)) {
      const { document } = await linearQuery<{ document: LinearDocument }>(
        "document",
        DOCUMENT_QUERY,
        { id: unit.externalId.slice(DOCUMENT_PREFIX.length) },
        creds.accessToken
      );
      const markdown = [`# ${document.title}`, document.content ?? ""].filter((s) => s.length > 0).join("\n\n");
      return { title: unit.title, markdown, url: document.url };
    }
    throw new Error(`Unknown Linear unit ${unit.externalId}`);
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean {
    const signature = headers["linear-signature"];
    if (!signature) return false;
    const expected = createHmac("sha256", env("LINEAR_WEBHOOK_SECRET")).update(rawBody).digest("hex");
    if (expected.length !== signature.length) return false;
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    const { webhookTimestamp } = JSON.parse(rawBody) as { webhookTimestamp?: unknown };
    return typeof webhookTimestamp === "number" && Math.abs(Date.now() - webhookTimestamp) <= WEBHOOK_TOLERANCE_MS;
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as {
      type?: unknown;
      organizationId?: unknown;
      data?: { id?: unknown; teamId?: unknown };
      updatedFrom?: { teamId?: unknown };
    } | null;
    const externalWorkspaceId = nonEmptyString(p?.organizationId);
    if (!externalWorkspaceId) return [];
    if (p?.type === "Issue") {
      const teamIds = [nonEmptyString(p.data?.teamId), nonEmptyString(p.updatedFrom?.teamId)];
      return [...new Set(teamIds.filter((id): id is string => Boolean(id)))]
        .map((entityExternalId) => ({ externalWorkspaceId, entityExternalId }));
    }
    if (p?.type === "Document") {
      const id = nonEmptyString(p.data?.id);
      return id ? [{ externalWorkspaceId, entityExternalId: `${DOCUMENT_PREFIX}${id}` }] : [];
    }
    return [];
  }
}
