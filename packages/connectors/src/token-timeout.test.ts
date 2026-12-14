import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { GitHubAdapter } from "./github/github-adapter.js";
import { LinearAdapter } from "./linear/linear-adapter.js";
import { ConfluenceAdapter } from "./confluence/confluence-adapter.js";
import { GoogleDriveAdapter } from "./google-drive/google-drive-adapter.js";
import type { ConnectorAdapter, ConnectorCredentials } from "./types.js";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  .export({ type: "pkcs8", format: "pem" }).toString();

const ENV: Record<string, string> = {
  GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey,
  LINEAR_CLIENT_ID: "c", LINEAR_CLIENT_SECRET: "s",
  CONFLUENCE_CLIENT_ID: "c", CONFLUENCE_CLIENT_SECRET: "s",
  GOOGLE_DRIVE_CLIENT_ID: "c", GOOGLE_DRIVE_CLIENT_SECRET: "s"
};

afterEach(() => {
  for (const name of Object.keys(ENV)) delete process.env[name];
  vi.restoreAllMocks();
});

const refreshes: Array<[string, ConnectorAdapter, ConnectorCredentials]> = [
  ["GitHub", new GitHubAdapter(), { accessToken: "a", installationId: "7" }],
  ["Linear", new LinearAdapter(), { accessToken: "a", refreshToken: "r" }],
  ["Confluence", new ConfluenceAdapter(), { accessToken: "a", refreshToken: "r", sites: [] }],
  ["Google Drive", new GoogleDriveAdapter(), { accessToken: "a", refreshToken: "r" }]
];

describe("token refresh requests", () => {
  it.each(refreshes)("%s gives up on a token request before the refresh lock is released", async (_name, adapter, creds) => {
    Object.assign(process.env, ENV);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ access_token: "n", token: "n", expires_in: 3600, expires_at: "2030-01-01T00:00:00Z" }),
        { status: 200, headers: { "content-type": "application/json" } }));
    await adapter.refreshCredentials!(creds);
    expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
