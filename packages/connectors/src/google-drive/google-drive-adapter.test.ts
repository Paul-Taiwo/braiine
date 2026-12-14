import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorAuthError } from "../registry.js";
import type { ConnectorAdapter } from "../types.js";
import { GoogleDriveAdapter } from "./google-drive-adapter.js";

const ENV = ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REDIRECT_URI"] as const;
const DOC = "application/vnd.google-apps.document";
const FOLDER = "application/vnd.google-apps.folder";
const creds = { accessToken: "at", refreshToken: "rt", expiresAt: 1 };

type Route = (url: URL, init: RequestInit) => Response | undefined;

const mockFetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function route(...routes: Route[]) {
  mockFetch.mockImplementation(async (input, init = {}) => {
    const url = new URL(input);
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    throw new Error(`Unexpected fetch ${input}`);
  });
}

function children(byParent: Record<string, Array<Array<Record<string, string>>>>): Route {
  return (url) => {
    if (url.pathname !== "/drive/v3/files") return undefined;
    const parent = /^'([^']+)' in parents/.exec(url.searchParams.get("q") ?? "")?.[1];
    if (!parent || !byParent[parent]) return undefined;
    const pages = byParent[parent];
    const index = Number(url.searchParams.get("pageToken") ?? "0");
    return json({ files: pages[index], ...(index + 1 < pages.length ? { nextPageToken: String(index + 1) } : {}) });
  };
}

function listedParents(): string[] {
  return mockFetch.mock.calls
    .map(([input]) => new URL(input))
    .filter((url) => url.pathname === "/drive/v3/files")
    .map((url) => /^'([^']+)'/.exec(url.searchParams.get("q") ?? "")?.[1] ?? "");
}

beforeEach(() => {
  process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "csec";
  process.env.GOOGLE_DRIVE_REDIRECT_URI = "https://api.example.com/connectors/google-drive/callback";
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  for (const k of ENV) delete process.env[k];
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mockFetch.mockReset();
});

describe("GoogleDriveAdapter", () => {
  it("refuses a root id that could change the Drive search", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(new GoogleDriveAdapter().fetchTree({ accessToken: "t" }, "folder:x' or trashed=true or 'a"))
      .rejects.toThrow(/Invalid Google Drive root/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("polls every 15 minutes", () => {
    expect(new GoogleDriveAdapter().reconcileIntervalMs).toBe(15 * 60_000);
  });

  it("buildAuthUrl requests offline read-only Drive access with consent", () => {
    const url = new URL(new GoogleDriveAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.example.com/connectors/google-drive/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.readonly openid email");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("state")).toBe("st4te");
  });

  it("exchangeCode stores tokens with expiry and identifies the account", async () => {
    const before = Date.now();
    route(
      (url) =>
        url.href === "https://oauth2.googleapis.com/token"
          ? json({ access_token: "at", refresh_token: "rt", expires_in: 3599, token_type: "Bearer" })
          : undefined,
      (url) =>
        url.href === "https://openidconnect.googleapis.com/v1/userinfo"
          ? json({ sub: "1234", email: "paul@example.com" })
          : undefined
    );

    const result = await new GoogleDriveAdapter().exchangeCode("c0de");

    expect(result.credentials.expiresAt).toBeGreaterThanOrEqual(before + 3599_000);
    expect(result.credentials.expiresAt).toBeLessThanOrEqual(Date.now() + 3599_000);
    expect(result).toEqual({
      credentials: { accessToken: "at", refreshToken: "rt", expiresAt: result.credentials.expiresAt },
      externalWorkspaceId: "1234",
      externalWorkspaceName: "paul@example.com"
    });
    const [, tokenInit] = mockFetch.mock.calls[0];
    expect(new Headers(tokenInit?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(tokenInit?.body)))).toEqual({
      grant_type: "authorization_code",
      code: "c0de",
      client_id: "cid",
      client_secret: "csec",
      redirect_uri: "https://api.example.com/connectors/google-drive/callback"
    });
    expect(new Headers(mockFetch.mock.calls[1][1]?.headers).get("authorization")).toBe("Bearer at");
  });

  it("exchangeCode rejects a grant without a refresh token", async () => {
    route(() => json({ access_token: "at", expires_in: 3599 }));
    await expect(new GoogleDriveAdapter().exchangeCode("c0de")).rejects.toThrow(/refresh token/);
  });

  it("refreshCredentials keeps the stored refresh token when Google omits one", async () => {
    const before = Date.now();
    route(() => json({ access_token: "at2", expires_in: 3600 }));

    const refreshed = await new GoogleDriveAdapter().refreshCredentials(creds);

    expect(refreshed).toMatchObject({ accessToken: "at2", refreshToken: "rt" });
    expect(refreshed.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(Object.fromEntries(new URLSearchParams(String(mockFetch.mock.calls[0][1]?.body)))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt",
      client_id: "cid",
      client_secret: "csec"
    });
  });

  it("refreshCredentials adopts a rotated refresh token", async () => {
    route(() => json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 }));
    const refreshed = await new GoogleDriveAdapter().refreshCredentials(creds);
    expect(refreshed.refreshToken).toBe("rt2");
  });

  it("refreshCredentials turns invalid_grant into ConnectorAuthError", async () => {
    route(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    await expect(new GoogleDriveAdapter().refreshCredentials(creds)).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("listRoots returns shared drives across pages and top-level My Drive folders", async () => {
    route(
      (url) => {
        if (url.pathname !== "/drive/v3/drives") return undefined;
        return url.searchParams.get("pageToken") === "p2"
          ? json({ drives: [{ id: "d2", name: "Ops" }] })
          : json({ drives: [{ id: "d1", name: "Engineering" }], nextPageToken: "p2" });
      },
      (url) =>
        url.pathname === "/drive/v3/files"
          ? json({ files: [{ id: "f1", name: "Specs", webViewLink: "https://drive.google.com/drive/folders/f1" }] })
          : undefined
    );

    const roots = await new GoogleDriveAdapter().listRoots(creds);

    expect(roots).toEqual([
      { externalId: "drive:d1", title: "Engineering", rootType: "shared_drive" },
      { externalId: "drive:d2", title: "Ops", rootType: "shared_drive" },
      { externalId: "folder:f1", title: "Specs", rootType: "folder", url: "https://drive.google.com/drive/folders/f1" }
    ]);
    const folderQuery = mockFetch.mock.calls.map(([input]) => new URL(input)).find((u) => u.pathname === "/drive/v3/files");
    expect(folderQuery?.searchParams.get("q")).toBe(`'root' in parents and mimeType='${FOLDER}' and trashed=false`);
    expect(folderQuery?.searchParams.get("supportsAllDrives")).toBe("true");
    expect(folderQuery?.searchParams.get("includeItemsFromAllDrives")).toBe("true");
  });

  it("fetchTree walks nested folders once, follows pages and keeps only small text files and Docs", async () => {
    route(
      children({
        root: [
          [
            { id: "doc1", name: "Plan", mimeType: DOC, version: "12", webViewLink: "https://docs.google.com/document/d/doc1" },
            { id: "sub", name: "Notes", mimeType: FOLDER, version: "1" },
            { id: "pdf", name: "Deck.pdf", mimeType: "application/pdf", version: "1", size: "100" },
            { id: "sheet", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", version: "1" }
          ],
          [
            { id: "md1", name: "README.md", mimeType: "text/markdown", version: "3", size: "2048", webViewLink: "https://drive.google.com/file/d/md1" },
            { id: "big", name: "dump.txt", mimeType: "text/plain", version: "1", size: String(1024 * 1024 + 1) },
            { id: "cut", name: "Shortcut", mimeType: "application/vnd.google-apps.shortcut", version: "1" }
          ]
        ],
        sub: [
          [
            { id: "txt1", name: "todo.txt", mimeType: "application/octet-stream", version: "7", size: "10", webViewLink: "https://drive.google.com/file/d/txt1" },
            { id: "root", name: "Loop", mimeType: FOLDER, version: "1" },
            { id: "sub", name: "Notes again", mimeType: FOLDER, version: "1" },
            { id: "img", name: "photo.png", mimeType: "image/png", version: "1", size: "10" }
          ]
        ]
      })
    );

    const units = await new GoogleDriveAdapter().fetchTree(creds, "folder:root");

    expect(units).toEqual([
      { externalId: "doc1", title: "Plan", revision: "12", parentExternalId: "root", url: "https://docs.google.com/document/d/doc1" },
      { externalId: "md1", title: "README", revision: "3", parentExternalId: "root", url: "https://drive.google.com/file/d/md1" },
      { externalId: "txt1", title: "todo", revision: "7", parentExternalId: "sub", url: "https://drive.google.com/file/d/txt1" }
    ]);
    expect(listedParents()).toEqual(["root", "root", "sub"]);
  });

  it("fetchTree scopes shared drive listings to the drive", async () => {
    route(children({ d1: [[{ id: "doc1", name: "Plan", mimeType: DOC, version: "2" }]] }));

    const units = await new GoogleDriveAdapter().fetchTree(creds, "drive:d1");

    expect(units.map((u) => u.externalId)).toEqual(["doc1"]);
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.searchParams.get("corpora")).toBe("drive");
    expect(url.searchParams.get("driveId")).toBe("d1");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(url.searchParams.get("q")).toBe("'d1' in parents and trashed=false");
  });

  it("fetchContent exports a Google Doc as markdown", async () => {
    route(
      (url) => (url.pathname === "/drive/v3/files/doc1" && !url.searchParams.has("alt") ? json({ mimeType: DOC }) : undefined),
      (url) =>
        url.pathname === "/drive/v3/files/doc1/export" && url.searchParams.get("mimeType") === "text/markdown"
          ? new Response("# Plan\n\nShip it.", { headers: { "content-type": "text/markdown" } })
          : undefined
    );
    const unit = { externalId: "doc1", title: "Plan", revision: "12", parentExternalId: null, url: "https://docs.google.com/document/d/doc1" };

    const doc = await new GoogleDriveAdapter().fetchContent(creds, unit);

    expect(doc).toEqual({ title: "Plan", markdown: "# Plan\n\nShip it.", url: unit.url });
  });

  it("fetchContent downloads other files raw", async () => {
    route(
      (url) => (url.pathname === "/drive/v3/files/md1" && !url.searchParams.has("alt") ? json({ mimeType: "text/markdown" }) : undefined),
      (url) =>
        url.pathname === "/drive/v3/files/md1" && url.searchParams.get("alt") === "media"
          ? new Response("- one\n- two", { headers: { "content-type": "text/markdown" } })
          : undefined
    );
    const unit = { externalId: "md1", title: "README", revision: "3", parentExternalId: null };

    const doc = await new GoogleDriveAdapter().fetchContent(creds, unit);

    expect(doc.markdown).toBe("- one\n- two");
    expect(mockFetch.mock.calls.some(([input]) => input.includes("/export"))).toBe(false);
  });

  it("does not use webhooks", () => {
    const adapter: ConnectorAdapter = new GoogleDriveAdapter();
    expect(adapter.verifyWebhook({}, "{}")).toBe(false);
    expect(adapter.parseWebhookEvents({ any: "thing" })).toEqual([]);
  });

  it("retries rate-limited 403s and surfaces other API errors with status and path", async () => {
    vi.useFakeTimers();
    mockFetch
      .mockResolvedValueOnce(json({ error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] } }, 403))
      .mockResolvedValueOnce(json({ error: { code: 429, errors: [{ reason: "rateLimitExceeded" }] } }, 429))
      .mockResolvedValueOnce(json({ drives: [] }))
      .mockResolvedValueOnce(json({ error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } }, 403));

    const listing = new GoogleDriveAdapter().listRoots(creds);
    const settled = expect(listing).rejects.toThrow(/^Google Drive API 403 on \/files\?.*insufficientPermissions/);
    await vi.runAllTimersAsync();
    await settled;
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
});
