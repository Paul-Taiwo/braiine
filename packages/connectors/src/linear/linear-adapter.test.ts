import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { ConnectorAuthError } from "../registry.js";
import type { SourceUnit } from "../types.js";
import { LinearAdapter } from "./linear-adapter.js";

const ENV = ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_REDIRECT_URI", "LINEAR_WEBHOOK_SECRET"] as const;
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
const TOKEN_URL = "https://api.linear.app/oauth/token";
const GRAPHQL_URL = "https://api.linear.app/graphql";

const mockFetch = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal("fetch", mockFetch);
  process.env.LINEAR_CLIENT_ID = "cid";
  process.env.LINEAR_CLIENT_SECRET = "csec";
  process.env.LINEAR_REDIRECT_URI = "https://api.example.com/connectors/linear/callback";
  process.env.LINEAR_WEBHOOK_SECRET = "whsec";
});

afterEach(() => {
  for (const k of ENV) delete process.env[k];
  mockFetch.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  await Promise.allSettled([promise, vi.runAllTimersAsync()]);
  return promise;
}

function call(index: number): { url: string; init: RequestInit } {
  const [url, init] = mockFetch.mock.calls[index] ?? [];
  return { url: String(url), init: init ?? {} };
}

function formParams(index: number): URLSearchParams {
  return new URLSearchParams(String(call(index).init.body));
}

function graphqlBody(index: number): { query: string; variables: Record<string, unknown> } {
  return JSON.parse(String(call(index).init.body)) as { query: string; variables: Record<string, unknown> };
}

function sign(body: string, secret = "whsec"): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

describe("LinearAdapter auth", () => {
  it("buildAuthUrl requests read scope with forced consent", () => {
    const url = new URL(new LinearAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.example.com/connectors/linear/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("read");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  it("exchangeCode stores refresh token and expiry, then names the workspace after the organization", async () => {
    mockFetch
      .mockResolvedValueOnce(json({ access_token: "at1", token_type: "Bearer", expires_in: 86399, refresh_token: "rt1" }))
      .mockResolvedValueOnce(json({ data: { organization: { id: "org-1", name: "Acme" } } }));

    const result = await settle(new LinearAdapter().exchangeCode("c0de"));

    expect(call(0).url).toBe(TOKEN_URL);
    expect(new Headers(call(0).init.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(formParams(0))).toEqual({
      grant_type: "authorization_code",
      code: "c0de",
      redirect_uri: "https://api.example.com/connectors/linear/callback",
      client_id: "cid",
      client_secret: "csec"
    });
    expect(call(1).url).toBe(GRAPHQL_URL);
    expect(new Headers(call(1).init.headers).get("authorization")).toBe("Bearer at1");
    expect(result).toEqual({
      credentials: { accessToken: "at1", refreshToken: "rt1", expiresAt: NOW + 86399 * 1000 },
      externalWorkspaceId: "org-1",
      externalWorkspaceName: "Acme"
    });
  });

  it("exchangeCode works for long-lived tokens without refresh token or expiry", async () => {
    mockFetch
      .mockResolvedValueOnce(json({ access_token: "at1", token_type: "Bearer" }))
      .mockResolvedValueOnce(json({ data: { organization: { id: "org-1", name: "Acme" } } }));

    const result = await settle(new LinearAdapter().exchangeCode("c0de"));

    expect(result.credentials).toEqual({ accessToken: "at1" });
  });

  it("exchangeCode surfaces a failed exchange", async () => {
    mockFetch.mockResolvedValueOnce(json({ error: "invalid_client" }, 401));
    await expect(settle(new LinearAdapter().exchangeCode("c0de"))).rejects.toThrow(/Linear OAuth exchange failed \(401\)/);
  });

  it("refreshCredentials rotates tokens", async () => {
    mockFetch.mockResolvedValueOnce(json({ access_token: "at2", expires_in: 3600, refresh_token: "rt2" }));

    const creds = await new LinearAdapter().refreshCredentials({ accessToken: "at1", refreshToken: "rt1", expiresAt: NOW });

    expect(call(0).url).toBe(TOKEN_URL);
    expect(Object.fromEntries(formParams(0))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt1",
      client_id: "cid",
      client_secret: "csec"
    });
    expect(creds).toEqual({ accessToken: "at2", refreshToken: "rt2", expiresAt: NOW + 3600 * 1000 });
  });

  it("refreshCredentials keeps the old refresh token when none is returned", async () => {
    mockFetch.mockResolvedValueOnce(json({ access_token: "at2", expires_in: 3600 }));

    const creds = await new LinearAdapter().refreshCredentials({ accessToken: "at1", refreshToken: "rt1", expiresAt: NOW });

    expect(creds).toEqual({ accessToken: "at2", refreshToken: "rt1", expiresAt: NOW + 3600 * 1000 });
  });

  it("refreshCredentials throws ConnectorAuthError on invalid_grant", async () => {
    mockFetch.mockResolvedValueOnce(json({ error: "invalid_grant", error_description: "revoked" }, 400));
    await expect(
      new LinearAdapter().refreshCredentials({ accessToken: "at1", refreshToken: "rt1" })
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("refreshCredentials throws ConnectorAuthError on 401", async () => {
    mockFetch.mockResolvedValueOnce(json({ error: "invalid_client" }, 401));
    await expect(
      new LinearAdapter().refreshCredentials({ accessToken: "at1", refreshToken: "rt1" })
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("refreshCredentials treats a server error as transient", async () => {
    mockFetch.mockResolvedValueOnce(new Response("upstream down", { status: 503 }));
    const error = await new LinearAdapter()
      .refreshCredentials({ accessToken: "at1", refreshToken: "rt1" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConnectorAuthError);
  });

  it("refreshCredentials requires a refresh token", async () => {
    await expect(new LinearAdapter().refreshCredentials({ accessToken: "at1" })).rejects.toBeInstanceOf(
      ConnectorAuthError
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("LinearAdapter sync", () => {
  const creds = { accessToken: "at1" };

  it("listRoots pages through teams", async () => {
    mockFetch
      .mockResolvedValueOnce(
        json({
          data: {
            teams: {
              nodes: [{ id: "t1", name: "Engineering", key: "ENG" }],
              pageInfo: { hasNextPage: true, endCursor: "c1" }
            }
          }
        })
      )
      .mockResolvedValueOnce(
        json({
          data: {
            teams: { nodes: [{ id: "t2", name: "Design", key: "DES" }], pageInfo: { hasNextPage: false, endCursor: null } }
          }
        })
      );

    const roots = await settle(new LinearAdapter().listRoots(creds));

    expect(roots).toEqual([
      { externalId: "t1", title: "Engineering", rootType: "team" },
      { externalId: "t2", title: "Design", rootType: "team" }
    ]);
    expect(graphqlBody(0).variables.after).toBeUndefined();
    expect(graphqlBody(1).variables.after).toBe("c1");
  });

  it("fetchTree collects unarchived issues and project documents across pages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        json({
          data: {
            team: {
              issues: {
                nodes: [{ id: "i1", identifier: "ENG-1", title: "Fix login", updatedAt: "2026-10-01T00:00:00Z", url: "https://linear.app/acme/issue/ENG-1" }],
                pageInfo: { hasNextPage: true, endCursor: "ic1" }
              }
            }
          }
        })
      )
      .mockResolvedValueOnce(
        json({
          data: {
            team: {
              issues: {
                nodes: [{ id: "i2", identifier: "ENG-2", title: "Add SSO", updatedAt: "2026-10-02T00:00:00Z", url: "https://linear.app/acme/issue/ENG-2" }],
                pageInfo: { hasNextPage: false, endCursor: null }
              }
            }
          }
        })
      )
      .mockResolvedValueOnce(
        json({
          data: {
            documents: {
              nodes: [{ id: "d1", title: "Spec", updatedAt: "2026-10-03T00:00:00Z", url: "https://linear.app/acme/document/spec-d1" }],
              pageInfo: { hasNextPage: true, endCursor: "dc1" }
            }
          }
        })
      )
      .mockResolvedValueOnce(
        json({
          data: { documents: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }
        })
      );

    const units = await settle(new LinearAdapter().fetchTree(creds, "t1"));

    expect(units).toEqual([
      { externalId: "issue:i1", title: "ENG-1 Fix login", revision: "2026-10-01T00:00:00Z", parentExternalId: null, url: "https://linear.app/acme/issue/ENG-1" },
      { externalId: "issue:i2", title: "ENG-2 Add SSO", revision: "2026-10-02T00:00:00Z", parentExternalId: null, url: "https://linear.app/acme/issue/ENG-2" },
      { externalId: "document:d1", title: "Spec", revision: "2026-10-03T00:00:00Z", parentExternalId: null, url: "https://linear.app/acme/document/spec-d1" }
    ]);
    expect(graphqlBody(0).query).toContain("includeArchived: false");
    expect(graphqlBody(0).variables).toEqual({ teamId: "t1" });
    expect(graphqlBody(1).variables).toEqual({ teamId: "t1", after: "ic1" });
    expect(graphqlBody(2).query).toContain("accessibleTeams");
    expect(graphqlBody(2).query).toContain("{ team: { id: { eq: $teamId } } }");
    expect(graphqlBody(2).variables).toEqual({ teamId: "t1" });
    expect(graphqlBody(3).variables).toEqual({ teamId: "t1", after: "dc1" });
  });

  it("fetchContent renders an issue with its fields and description", async () => {
    mockFetch.mockResolvedValueOnce(
      json({
        data: {
          issue: {
            identifier: "ENG-1",
            title: "Fix login",
            description: "Users get **logged out**.",
            url: "https://linear.app/acme/issue/ENG-1",
            priority: 2,
            priorityLabel: "High",
            state: { name: "In Progress" },
            assignee: { name: "Ada" },
            labels: { nodes: [{ name: "bug" }, { name: "auth" }] },
            project: { name: "Q4 Hardening" }
          }
        }
      })
    );
    const unit: SourceUnit = { externalId: "issue:i1", title: "ENG-1 Fix login", revision: "r", parentExternalId: null };

    const doc = await settle(new LinearAdapter().fetchContent(creds, unit));

    expect(graphqlBody(0).variables).toEqual({ id: "i1" });
    expect(doc).toEqual({
      title: "ENG-1 Fix login",
      url: "https://linear.app/acme/issue/ENG-1",
      markdown: [
        "# ENG-1 Fix login",
        "",
        "- Status: In Progress",
        "- Assignee: Ada",
        "- Priority: High",
        "- Labels: bug, auth",
        "- Project: Q4 Hardening",
        "",
        "Users get **logged out**."
      ].join("\n")
    });
  });

  it("fetchContent leaves out issue fields that are not set", async () => {
    mockFetch.mockResolvedValueOnce(
      json({
        data: {
          issue: {
            identifier: "ENG-2",
            title: "Add SSO",
            description: null,
            url: "https://linear.app/acme/issue/ENG-2",
            priority: 0,
            priorityLabel: "No priority",
            state: { name: "Todo" },
            assignee: null,
            labels: { nodes: [] },
            project: null
          }
        }
      })
    );
    const unit: SourceUnit = { externalId: "issue:i2", title: "ENG-2 Add SSO", revision: "r", parentExternalId: null };

    const doc = await settle(new LinearAdapter().fetchContent(creds, unit));

    expect(doc.markdown).toBe("# ENG-2 Add SSO\n\n- Status: Todo");
  });

  it("fetchContent renders a document", async () => {
    mockFetch.mockResolvedValueOnce(
      json({ data: { document: { title: "Spec", content: "## Goals\n\nShip it.", url: "https://linear.app/acme/document/spec-d1" } } })
    );
    const unit: SourceUnit = { externalId: "document:d1", title: "Spec", revision: "r", parentExternalId: null };

    const doc = await settle(new LinearAdapter().fetchContent(creds, unit));

    expect(graphqlBody(0).variables).toEqual({ id: "d1" });
    expect(doc).toEqual({ title: "Spec", url: "https://linear.app/acme/document/spec-d1", markdown: "# Spec\n\n## Goals\n\nShip it." });
  });

  it("fetchContent rejects an unknown unit kind", async () => {
    const unit: SourceUnit = { externalId: "comment:x", title: "x", revision: "r", parentExternalId: null };
    await expect(settle(new LinearAdapter().fetchContent(creds, unit))).rejects.toThrow(/Unknown Linear unit/);
  });
});

describe("LinearAdapter client errors", () => {
  const creds = { accessToken: "at1" };
  const teamsPage = () => json({ data: { teams: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });

  it("retries after HTTP 429 using retry-after", async () => {
    mockFetch.mockResolvedValueOnce(json({}, 429, { "retry-after": "3" })).mockResolvedValueOnce(teamsPage());
    await expect(settle(new LinearAdapter().listRoots(creds))).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries after a RATELIMITED GraphQL error using the reset header", async () => {
    mockFetch
      .mockResolvedValueOnce(
        json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }, 400, {
          "x-ratelimit-requests-reset": String(NOW + 5000)
        })
      )
      .mockResolvedValueOnce(teamsPage());
    await expect(settle(new LinearAdapter().listRoots(creds))).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("reports a GraphQL authentication error as 401", async () => {
    mockFetch.mockResolvedValueOnce(
      json(
        { errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR", type: "authentication error" } }] },
        400
      )
    );
    await expect(settle(new LinearAdapter().listRoots(creds))).rejects.toThrow(/^Linear API 401 on teams: /);
  });

  it("reports other failures with status and excerpt", async () => {
    mockFetch.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    await expect(settle(new LinearAdapter().listRoots(creds))).rejects.toThrow("Linear API 500 on teams: boom");
  });

  it("reports GraphQL errors returned with 200", async () => {
    mockFetch.mockResolvedValueOnce(json({ errors: [{ message: "Entity not found" }] }));
    await expect(settle(new LinearAdapter().listRoots(creds))).rejects.toThrow(/^Linear API 200 on teams: .*Entity not found/);
  });
});

describe("LinearAdapter webhooks", () => {
  function body(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({ action: "update", type: "Issue", organizationId: "org-1", data: { id: "i1", teamId: "t1" }, webhookTimestamp: NOW, ...overrides });
  }

  it("accepts a fresh, correctly signed delivery", () => {
    const raw = body();
    expect(new LinearAdapter().verifyWebhook({ "linear-signature": sign(raw) }, raw)).toBe(true);
  });

  it("rejects a missing, wrong or malformed signature", () => {
    const adapter = new LinearAdapter();
    const raw = body();
    expect(adapter.verifyWebhook({}, raw)).toBe(false);
    expect(adapter.verifyWebhook({ "linear-signature": sign(raw, "other") }, raw)).toBe(false);
    expect(adapter.verifyWebhook({ "linear-signature": "deadbeef" }, raw)).toBe(false);
  });

  it("rejects a delivery more than 60 seconds old or ahead", () => {
    const adapter = new LinearAdapter();
    const stale = body({ webhookTimestamp: NOW - 61_000 });
    const future = body({ webhookTimestamp: NOW + 61_000 });
    const missing = body({ webhookTimestamp: undefined });
    expect(adapter.verifyWebhook({ "linear-signature": sign(stale) }, stale)).toBe(false);
    expect(adapter.verifyWebhook({ "linear-signature": sign(future) }, future)).toBe(false);
    expect(adapter.verifyWebhook({ "linear-signature": sign(missing) }, missing)).toBe(false);
  });

  it("maps an Issue event to its team root", () => {
    expect(
      new LinearAdapter().parseWebhookEvents({ action: "create", type: "Issue", organizationId: "org-1", data: { id: "i9", teamId: "t1" } })
    ).toEqual([{ externalWorkspaceId: "org-1", entityExternalId: "t1" }]);
  });

  it("syncs both the old and new team when an issue moves teams", () => {
    expect(
      new LinearAdapter().parseWebhookEvents({ action: "update", type: "Issue", organizationId: "org-1",
        data: { id: "i9", teamId: "t2" }, updatedFrom: { teamId: "t1" } })
    ).toEqual([
      { externalWorkspaceId: "org-1", entityExternalId: "t2" },
      { externalWorkspaceId: "org-1", entityExternalId: "t1" }
    ]);
  });

  it("maps a Document event to the document unit", () => {
    expect(
      new LinearAdapter().parseWebhookEvents({ action: "update", type: "Document", organizationId: "org-1", data: { id: "d1" } })
    ).toEqual([{ externalWorkspaceId: "org-1", entityExternalId: "document:d1" }]);
  });

  it("ignores other entity types and malformed payloads", () => {
    const adapter = new LinearAdapter();
    expect(adapter.parseWebhookEvents({ type: "Comment", organizationId: "org-1", data: { id: "c1" } })).toEqual([]);
    expect(adapter.parseWebhookEvents({ type: "Issue", organizationId: "org-1", data: {} })).toEqual([]);
    expect(adapter.parseWebhookEvents({ type: "Document", data: { id: "d1" } })).toEqual([]);
    expect(adapter.parseWebhookEvents(null)).toEqual([]);
    expect(adapter.parseWebhookEvents("nope")).toEqual([]);
  });
});
