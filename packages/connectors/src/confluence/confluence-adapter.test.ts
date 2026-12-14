import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfluenceAdapter } from "./confluence-adapter.js";
import { ConnectorAuthError } from "../registry.js";
import type { ConnectorAdapter, ConnectorCredentials } from "../types.js";

const ENV = ["CONFLUENCE_CLIENT_ID", "CONFLUENCE_CLIENT_SECRET", "CONFLUENCE_REDIRECT_URI"] as const;
const GATEWAY = "https://api.atlassian.com/ex/confluence";
const NOW = 1_700_000_000_000;

const mockFetch = vi.fn();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function requestAt(index: number): { url: string; init: RequestInit } {
  const [url, init] = mockFetch.mock.calls[index] as [string, RequestInit];
  return { url, init };
}

const siteA = { id: "cloud-a", name: "Acme", url: "https://acme.atlassian.net" };
const siteB = { id: "cloud-b", name: "Beta", url: "https://beta.atlassian.net" };

function creds(sites = [siteA]): ConnectorCredentials {
  return { accessToken: "at", refreshToken: "rt", expiresAt: NOW, sites };
}

beforeEach(() => {
  process.env.CONFLUENCE_CLIENT_ID = "cid";
  process.env.CONFLUENCE_CLIENT_SECRET = "csec";
  process.env.CONFLUENCE_REDIRECT_URI = "https://api.example.com/connectors/confluence/callback";
  vi.stubGlobal("fetch", mockFetch);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  for (const k of ENV) delete process.env[k];
  mockFetch.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConfluenceAdapter", () => {
  it("declares env, kind and a reconcile interval", () => {
    const adapter = new ConfluenceAdapter();
    expect(adapter.kind).toBe("confluence");
    expect(adapter.requiredEnv).toEqual(ENV);
    expect(adapter.reconcileIntervalMs).toBe(15 * 60_000);
  });

  it("buildAuthUrl requests granular read scopes with offline access and consent", () => {
    const url = new URL(new ConfluenceAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(url.searchParams.get("audience")).toBe("api.atlassian.com");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual(
      ["offline_access", "read:page:confluence", "read:space:confluence"]
    );
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.example.com/connectors/confluence/callback");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  it("exchangeCode stores tokens and the accessible Confluence sites", async () => {
    mockFetch
      .mockResolvedValueOnce(json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "x" }))
      .mockResolvedValueOnce(
        json([
          { ...siteB, scopes: ["read:page:confluence", "read:space:confluence"], avatarUrl: "" },
          { id: "jira-only", name: "Jira", url: "https://j.atlassian.net", scopes: ["read:jira-work"], avatarUrl: "" },
          { ...siteA, scopes: ["read:page:confluence"], avatarUrl: "" }
        ])
      );

    const result = await new ConfluenceAdapter().exchangeCode("c0de");

    const token = requestAt(0);
    expect(token.url).toBe("https://auth.atlassian.com/oauth/token");
    expect(JSON.parse(String(token.init.body))).toEqual({
      grant_type: "authorization_code",
      client_id: "cid",
      client_secret: "csec",
      code: "c0de",
      redirect_uri: "https://api.example.com/connectors/confluence/callback"
    });
    const resources = requestAt(1);
    expect(resources.url).toBe("https://api.atlassian.com/oauth/token/accessible-resources");
    expect(new Headers(resources.init.headers).get("Authorization")).toBe("Bearer at");

    expect(result.credentials).toEqual({
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: NOW + 3600_000,
      sites: [siteB, siteA]
    });
    expect(result.externalWorkspaceId).toBe("cloud-a,cloud-b");
    expect(result.externalWorkspaceName).toBe("Beta, Acme");
  });

  it("exchangeCode throws when no Confluence site is accessible", async () => {
    mockFetch
      .mockResolvedValueOnce(json({ access_token: "at", refresh_token: "rt", expires_in: 3600 }))
      .mockResolvedValueOnce(json([{ id: "j", name: "Jira", url: "https://j.atlassian.net", scopes: ["read:jira-work"] }]));
    await expect(new ConfluenceAdapter().exchangeCode("c0de")).rejects.toThrow(/no Confluence site/i);
  });

  it("exchangeCode surfaces a failed token exchange", async () => {
    mockFetch.mockResolvedValueOnce(json({ error: "invalid_grant" }, 403));
    await expect(new ConfluenceAdapter().exchangeCode("bad")).rejects.toThrow(/Confluence OAuth exchange failed \(403\)/);
  });

  it("refreshCredentials stores the rotated refresh token and keeps sites", async () => {
    mockFetch.mockResolvedValueOnce(json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 }));

    const next = await new ConfluenceAdapter().refreshCredentials(creds([siteA, siteB]));

    expect(JSON.parse(String(requestAt(0).init.body))).toEqual({
      grant_type: "refresh_token",
      client_id: "cid",
      client_secret: "csec",
      refresh_token: "rt"
    });
    expect(next).toEqual({ accessToken: "at2", refreshToken: "rt2", expiresAt: NOW + 3600_000, sites: [siteA, siteB] });
  });

  it("refreshCredentials throws ConnectorAuthError when the refresh token is rejected", async () => {
    mockFetch.mockResolvedValueOnce(
      json({ error: "invalid_grant", error_description: "Unknown or invalid refresh token." }, 403)
    );
    await expect(new ConfluenceAdapter().refreshCredentials(creds())).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("refreshCredentials throws a plain error on a server failure", async () => {
    mockFetch.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    const error = await new ConfluenceAdapter().refreshCredentials(creds()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConnectorAuthError);
  });

  it("listRoots pages through spaces on every site and suffixes titles with the site name", async () => {
    mockFetch
      .mockResolvedValueOnce(
        json({
          results: [{ id: "1", key: "ENG", name: "Engineering", _links: { webui: "/spaces/ENG" } }],
          _links: { next: "/wiki/api/v2/spaces?cursor=abc", base: "https://acme.atlassian.net/wiki" }
        })
      )
      .mockResolvedValueOnce(
        json({ results: [{ id: "2", key: "HR", name: "People", _links: { webui: "/spaces/HR" } }], _links: {} })
      )
      .mockResolvedValueOnce(
        json({ results: [{ id: "3", key: "OPS", name: "Ops", _links: { webui: "/spaces/OPS" } }], _links: {} })
      );

    const roots = await new ConfluenceAdapter().listRoots(creds([siteA, siteB]));

    expect(requestAt(0).url).toBe(`${GATEWAY}/cloud-a/wiki/api/v2/spaces?limit=250&status=current`);
    expect(requestAt(1).url).toBe(`${GATEWAY}/cloud-a/wiki/api/v2/spaces?cursor=abc`);
    expect(requestAt(2).url).toBe(`${GATEWAY}/cloud-b/wiki/api/v2/spaces?limit=250&status=current`);
    expect(roots).toEqual([
      {
        externalId: "cloud-a:1",
        title: "Engineering (Acme)",
        rootType: "space",
        url: "https://acme.atlassian.net/wiki/spaces/ENG"
      },
      { externalId: "cloud-a:2", title: "People (Acme)", rootType: "space", url: "https://acme.atlassian.net/wiki/spaces/HR" },
      { externalId: "cloud-b:3", title: "Ops (Beta)", rootType: "space", url: "https://beta.atlassian.net/wiki/spaces/OPS" }
    ]);
  });

  it("listRoots leaves titles bare for a single site", async () => {
    mockFetch.mockResolvedValueOnce(
      json({ results: [{ id: "1", key: "ENG", name: "Engineering", _links: { webui: "/spaces/ENG" } }], _links: {} })
    );
    const roots = await new ConfluenceAdapter().listRoots(creds());
    expect(roots.map((r) => r.title)).toEqual(["Engineering"]);
  });

  it("fetchTree pages through current pages in the space", async () => {
    mockFetch
      .mockResolvedValueOnce(
        json({
          results: [{ id: "10", title: "Home", version: { number: 3 }, _links: { webui: "/spaces/ENG/pages/10/Home" } }],
          _links: { next: "/wiki/api/v2/spaces/1/pages?cursor=xyz" }
        })
      )
      .mockResolvedValueOnce(
        json({
          results: [{ id: "11", title: "Runbook", version: { number: 7 }, _links: { webui: "/spaces/ENG/pages/11/Runbook" } }],
          _links: {}
        })
      );

    const units = await new ConfluenceAdapter().fetchTree(creds(), "cloud-a:1");

    expect(requestAt(0).url).toBe(`${GATEWAY}/cloud-a/wiki/api/v2/spaces/1/pages?limit=250&status=current`);
    expect(requestAt(1).url).toBe(`${GATEWAY}/cloud-a/wiki/api/v2/spaces/1/pages?cursor=xyz`);
    expect(units).toEqual([
      {
        externalId: "cloud-a:10",
        title: "Home",
        revision: "3",
        parentExternalId: null,
        url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/10/Home"
      },
      {
        externalId: "cloud-a:11",
        title: "Runbook",
        revision: "7",
        parentExternalId: null,
        url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/11/Runbook"
      }
    ]);
  });

  it("fetchTree rejects a root on a site the connection cannot see", async () => {
    await expect(new ConfluenceAdapter().fetchTree(creds(), "cloud-z:1")).rejects.toThrow(/cloud-z/);
  });

  it("fetchContent converts the storage body to markdown", async () => {
    mockFetch.mockResolvedValueOnce(
      json({ id: "10", title: "Home", body: { storage: { value: "<h1>Hi</h1><p>there</p>", representation: "storage" } } })
    );
    const unit = { externalId: "cloud-a:10", title: "Home", revision: "3", parentExternalId: null, url: "https://u" };

    const doc = await new ConfluenceAdapter().fetchContent(creds(), unit);

    expect(requestAt(0).url).toBe(`${GATEWAY}/cloud-a/wiki/api/v2/pages/10?body-format=storage`);
    expect(new Headers(requestAt(0).init.headers).get("Authorization")).toBe("Bearer at");
    expect(doc).toEqual({ title: "Home", markdown: "# Hi\n\nthere", url: "https://u" });
  });

  it("API errors carry the status and path so the platform can flag re-auth", async () => {
    mockFetch.mockResolvedValueOnce(new Response("Unauthorized; scope does not match", { status: 401 }));
    const unit = { externalId: "cloud-a:10", title: "Home", revision: "3", parentExternalId: null };
    await expect(new ConfluenceAdapter().fetchContent(creds(), unit)).rejects.toThrow(
      "Confluence API 401 on /wiki/api/v2/pages/10?body-format=storage: Unauthorized; scope does not match"
    );
  });

  it("retries a 429 after Retry-After", async () => {
    mockFetch
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(json({ results: [], _links: {} }));
    await expect(new ConfluenceAdapter().listRoots(creds())).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("has no webhooks", () => {
    const adapter: ConnectorAdapter = new ConfluenceAdapter();
    expect(adapter.verifyWebhook({}, "{}")).toBe(false);
    expect(adapter.parseWebhookEvents({ anything: true })).toEqual([]);
  });
});
