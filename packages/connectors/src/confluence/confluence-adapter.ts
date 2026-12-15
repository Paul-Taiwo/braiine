import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";
import { ConnectorAuthError, TOKEN_REQUEST_TIMEOUT_MS } from "../registry.js";
import { confluenceFetch } from "./client.js";
import { storageToMarkdown } from "./storage-to-markdown.js";

const AUTH_URL = "https://auth.atlassian.com/authorize";
const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";
const SCOPES = ["read:page:confluence", "read:space:confluence", "offline_access"];
const PAGE_LIMIT = 250;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

interface ConfluenceSite {
  id: string;
  name: string;
  url: string;
}

interface AccessibleResource extends ConfluenceSite {
  scopes: string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface ConfluencePaginated<T> {
  results: T[];
  _links?: { next?: string };
}

interface ConfluenceSpace {
  id: string;
  name: string;
  _links: { webui: string };
}

interface ConfluencePage {
  id: string;
  title: string;
  version: { number: number };
  _links: { webui: string };
}

interface ConfluencePageWithBody {
  title: string;
  body: { storage: { value: string } };
}

function isSite(value: unknown): value is ConfluenceSite {
  if (typeof value !== "object" || value === null) return false;
  const site = value as Record<string, unknown>;
  return typeof site.id === "string" && typeof site.name === "string" && typeof site.url === "string";
}

function sitesOf(creds: ConnectorCredentials): ConfluenceSite[] {
  const sites = creds.sites;
  if (!Array.isArray(sites) || !sites.every(isSite)) throw new Error("Confluence credentials are missing sites");
  return sites;
}

function siteFor(creds: ConnectorCredentials, cloudId: string): ConfluenceSite {
  const site = sitesOf(creds).find((s) => s.id === cloudId);
  if (!site) throw new Error(`Confluence site ${cloudId} is not part of this connection`);
  return site;
}

function splitId(externalId: string): [cloudId: string, id: string] {
  const at = externalId.indexOf(":");
  if (at < 0) throw new Error(`Invalid Confluence id: ${externalId}`);
  return [externalId.slice(0, at), externalId.slice(at + 1)];
}

function webUrl(site: ConfluenceSite, webui: string): string {
  return `${site.url}/wiki${webui}`;
}

async function listAll<T>(cloudId: string, firstPath: string, accessToken: string): Promise<T[]> {
  const items: T[] = [];
  let path: string | undefined = firstPath;
  while (path) {
    const page: ConfluencePaginated<T> = await confluenceFetch(cloudId, path, accessToken);
    items.push(...page.results);
    path = page._links?.next;
  }
  return items;
}

function postToken(body: Record<string, string>): Promise<Response> {
  return fetch(TOKEN_URL, {
    method: "POST",
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, client_id: env("CONFLUENCE_CLIENT_ID"), client_secret: env("CONFLUENCE_CLIENT_SECRET") })
  });
}

function toCredentials(data: TokenResponse, sites: ConfluenceSite[]): ConnectorCredentials {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    sites
  };
}

export class ConfluenceAdapter implements ConnectorAdapter {
  readonly kind = "confluence";
  readonly requiredEnv = ["CONFLUENCE_CLIENT_ID", "CONFLUENCE_CLIENT_SECRET", "CONFLUENCE_REDIRECT_URI"] as const;
  readonly reconcileIntervalMs = 15 * 60_000;

  buildAuthUrl(state: string): string {
    const url = new URL(AUTH_URL);
    url.searchParams.set("audience", "api.atlassian.com");
    url.searchParams.set("client_id", env("CONFLUENCE_CLIENT_ID"));
    url.searchParams.set("scope", SCOPES.join(" "));
    url.searchParams.set("redirect_uri", env("CONFLUENCE_REDIRECT_URI"));
    url.searchParams.set("state", state);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("prompt", "consent");
    return url.toString();
  }

  async exchangeCode(code: string) {
    const res = await postToken({ grant_type: "authorization_code", code, redirect_uri: env("CONFLUENCE_REDIRECT_URI") });
    if (!res.ok) {
      throw new Error(`Confluence OAuth exchange failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const data = (await res.json()) as TokenResponse;

    const resourcesRes = await fetch(RESOURCES_URL, {
      headers: { Authorization: `Bearer ${data.access_token}`, Accept: "application/json" }
    });
    if (!resourcesRes.ok) {
      throw new Error(
        `Confluence accessible-resources failed (${resourcesRes.status}): ${(await resourcesRes.text()).slice(0, 300)}`
      );
    }
    const resources = (await resourcesRes.json()) as AccessibleResource[];
    const sites = resources
      .filter((r) => r.scopes.some((s) => s.endsWith(":confluence")))
      .map(({ id, name, url }) => ({ id, name, url }));
    if (sites.length === 0) throw new Error("No Confluence site is accessible with this Atlassian account");

    return {
      credentials: toCredentials(data, sites),
      externalWorkspaceId: sites.map((s) => s.id).sort().join(","),
      externalWorkspaceName: sites.map((s) => s.name).join(", ")
    };
  }

  async refreshCredentials(creds: ConnectorCredentials): Promise<ConnectorCredentials> {
    if (!creds.refreshToken) throw new ConnectorAuthError("Confluence connection has no refresh token");
    const res = await postToken({ grant_type: "refresh_token", refresh_token: creds.refreshToken });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      const message = `Confluence token refresh failed (${res.status}): ${text}`;
      if (res.status === 401 || res.status === 403 || text.includes("invalid_grant")) {
        throw new ConnectorAuthError(message);
      }
      throw new Error(message);
    }
    return toCredentials((await res.json()) as TokenResponse, sitesOf(creds));
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const sites = sitesOf(creds);
    const candidates: RootCandidate[] = [];
    for (const site of sites) {
      const spaces = await listAll<ConfluenceSpace>(
        site.id,
        `/wiki/api/v2/spaces?limit=${PAGE_LIMIT}&status=current`,
        creds.accessToken
      );
      for (const space of spaces) {
        candidates.push({
          externalId: `${site.id}:${space.id}`,
          title: sites.length > 1 ? `${space.name} (${site.name})` : space.name,
          rootType: "space",
          url: webUrl(site, space._links.webui)
        });
      }
    }
    return candidates;
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const [cloudId, spaceId] = splitId(rootExternalId);
    const site = siteFor(creds, cloudId);
    const pages = await listAll<ConfluencePage>(
      cloudId,
      `/wiki/api/v2/spaces/${spaceId}/pages?limit=${PAGE_LIMIT}&status=current`,
      creds.accessToken
    );
    return pages.map((page) => ({
      externalId: `${cloudId}:${page.id}`,
      title: page.title,
      revision: String(page.version.number),
      parentExternalId: null,
      url: webUrl(site, page._links.webui)
    }));
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    const [cloudId, pageId] = splitId(unit.externalId);
    const page = await confluenceFetch<ConfluencePageWithBody>(
      cloudId,
      `/wiki/api/v2/pages/${pageId}?body-format=storage`,
      creds.accessToken
    );
    return { title: page.title, markdown: storageToMarkdown(page.body.storage.value), url: unit.url };
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseWebhookEvents(): SourceChangeEvent[] {
    return [];
  }
}
