import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { GitHubAdapter } from "./github-adapter.js";
import { githubFetch } from "./client.js";
import { ConnectorAuthError } from "../registry.js";
import type { SourceUnit } from "../types.js";

const ENV = [
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_WEBHOOK_SECRET"
] as const;

const API = "https://api.github.com";
const MB = 1024 * 1024;

let publicKeyPem = "";
let privateKeyPem = "";

beforeAll(() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});

afterEach(() => {
  for (const k of ENV) delete process.env[k];
  vi.restoreAllMocks();
});

function setEnv() {
  process.env.GITHUB_APP_ID = "4242";
  process.env.GITHUB_APP_PRIVATE_KEY = privateKeyPem.replace(/\n/g, "\\n");
  process.env.GITHUB_APP_SLUG = "one-brain";
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.cid";
  process.env.GITHUB_APP_CLIENT_SECRET = "csec";
  process.env.GITHUB_WEBHOOK_SECRET = "whsec";
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function mockFetch(routes: Record<string, () => Response>): Call[] {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined
    });
    const route = routes[`${method} ${url}`];
    if (!route) return json({ message: "Not Found" }, 404);
    return route();
  });
  return calls;
}

function verifyAppJwt(authorization: string | undefined) {
  const jwt = (authorization ?? "").replace(/^Bearer /, "");
  const [header, payload, signature] = jwt.split(".");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  expect(verifier.verify(publicKeyPem, Buffer.from(signature, "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
  return JSON.parse(Buffer.from(payload, "base64url").toString()) as { iat: number; exp: number; iss: string };
}

const tokenRoute = () => json({ token: "ghs_install", expires_at: "2026-10-28T13:00:00Z" }, 201);

describe("GitHubAdapter", () => {
  it("buildAuthUrl points at the app installation page and carries state", () => {
    setEnv();
    const url = new URL(new GitHubAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://github.com/apps/one-brain/installations/new");
    expect(url.searchParams.get("state")).toBe("st4te");
  });

  it("exchangeCode verifies the installation belongs to the user and mints an installation token", async () => {
    setEnv();
    const calls = mockFetch({
      "POST https://github.com/login/oauth/access_token": () => json({ access_token: "ghu_user" }),
      [`GET ${API}/user/installations?per_page=100&page=1`]: () =>
        json({ total_count: 2, installations: [
          { id: 1, account: { login: "other", id: 1, type: "User" } },
          { id: 77, account: { login: "acme", id: 900, type: "Organization" } }
        ] }),
      [`GET ${API}/user/memberships/orgs/acme`]: () => json({ state: "active", role: "admin" }),
      [`POST ${API}/app/installations/77/access_tokens`]: tokenRoute
    });

    const result = await new GitHubAdapter().exchangeCode("the-code", { installation_id: "77", setup_action: "install" });

    expect(result).toEqual({
      credentials: { accessToken: "ghs_install", expiresAt: Date.parse("2026-10-28T13:00:00Z"), installationId: "77" },
      externalWorkspaceId: "77",
      externalWorkspaceName: "acme"
    });
    expect(JSON.parse(calls[0].body ?? "{}")).toEqual({ client_id: "Iv1.cid", client_secret: "csec", code: "the-code" });
    expect(calls[0].headers.accept).toBe("application/json");
    expect(calls[1].headers.authorization).toBe("Bearer ghu_user");
    const claims = verifyAppJwt(calls[3].headers.authorization);
    expect(claims.iss).toBe("4242");
    expect(claims.exp - claims.iat).toBe(600);
  });

  it("exchangeCode rejects an installation the user cannot access", async () => {
    setEnv();
    const calls = mockFetch({
      "POST https://github.com/login/oauth/access_token": () => json({ access_token: "ghu_user" }),
      [`GET ${API}/user/installations?per_page=100&page=1`]: () =>
        json({ total_count: 1, installations: [{ id: 1, account: { login: "mine" } }] })
    });

    await expect(new GitHubAdapter().exchangeCode("c", { installation_id: "77" })).rejects.toThrow(/installation 77/);
    expect(calls.some((c) => c.url.includes("/access_tokens"))).toBe(false);
  });

  it("exchangeCode rejects an org installation when the user is not an org admin", async () => {
    setEnv();
    const calls = mockFetch({
      "POST https://github.com/login/oauth/access_token": () => json({ access_token: "ghu_user" }),
      [`GET ${API}/user/installations?per_page=100&page=1`]: () =>
        json({ total_count: 1, installations: [{ id: 77, account: { login: "acme", id: 900, type: "Organization" } }] }),
      [`GET ${API}/user/memberships/orgs/acme`]: () => json({ state: "active", role: "member" })
    });

    await expect(new GitHubAdapter().exchangeCode("c", { installation_id: "77" })).rejects.toThrow(/admin/);
    expect(calls.some((c) => c.url.includes("/access_tokens"))).toBe(false);
  });

  it("exchangeCode accepts a personal installation only for the account owner", async () => {
    setEnv();
    const routes = (userId: number) => ({
      "POST https://github.com/login/oauth/access_token": () => json({ access_token: "ghu_user" }),
      [`GET ${API}/user/installations?per_page=100&page=1`]: () =>
        json({ total_count: 1, installations: [{ id: 77, account: { login: "paul", id: 5, type: "User" } }] }),
      [`GET ${API}/user`]: () => json({ id: userId, login: userId === 5 ? "paul" : "someone" }),
      [`POST ${API}/app/installations/77/access_tokens`]: tokenRoute
    });

    mockFetch(routes(6));
    await expect(new GitHubAdapter().exchangeCode("c", { installation_id: "77" })).rejects.toThrow(/admin|owner/);
    vi.restoreAllMocks();
    mockFetch(routes(5));
    await expect(new GitHubAdapter().exchangeCode("c", { installation_id: "77" }))
      .resolves.toMatchObject({ externalWorkspaceName: "paul" });
  });

  it("exchangeCode rejects a missing installation_id and a failed code exchange", async () => {
    setEnv();
    mockFetch({
      "POST https://github.com/login/oauth/access_token": () =>
        json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." })
    });
    const adapter = new GitHubAdapter();
    await expect(adapter.exchangeCode("c", {})).rejects.toThrow(/installation_id/);
    await expect(adapter.exchangeCode("c", { installation_id: "77" })).rejects.toThrow(/bad_verification_code/);
  });

  it("refreshCredentials mints a new installation token", async () => {
    setEnv();
    mockFetch({ [`POST ${API}/app/installations/77/access_tokens`]: tokenRoute });
    const creds = await new GitHubAdapter().refreshCredentials({ accessToken: "old", installationId: "77" });
    expect(creds).toEqual({ accessToken: "ghs_install", expiresAt: Date.parse("2026-10-28T13:00:00Z"), installationId: "77" });
  });

  it("refreshCredentials throws ConnectorAuthError when the installation is gone", async () => {
    setEnv();
    mockFetch({});
    await expect(
      new GitHubAdapter().refreshCredentials({ accessToken: "old", installationId: "77" })
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("listRoots pages through installation repositories", async () => {
    setEnv();
    const repo = (id: number) => ({ id, full_name: `acme/r${id}`, html_url: `https://github.com/acme/r${id}` });
    const firstPage = Array.from({ length: 100 }, (_, i) => repo(i + 1));
    mockFetch({
      [`GET ${API}/installation/repositories?per_page=100&page=1`]: () => json({ total_count: 101, repositories: firstPage }),
      [`GET ${API}/installation/repositories?per_page=100&page=2`]: () => json({ total_count: 101, repositories: [repo(101)] })
    });

    const roots = await new GitHubAdapter().listRoots({ accessToken: "ghs_install" });

    expect(roots).toHaveLength(101);
    expect(roots[100]).toEqual({ externalId: "101", title: "acme/r101", rootType: "repo", url: "https://github.com/acme/r101" });
  });

  const repoRoute = () =>
    json({ id: 9, full_name: "acme/docs", default_branch: "main", html_url: "https://github.com/acme/docs" });

  it("fetchTree keeps small text files on the default branch", async () => {
    setEnv();
    mockFetch({
      [`GET ${API}/repositories/9`]: repoRoute,
      [`GET ${API}/repos/acme/docs/git/trees/main?recursive=1`]: () =>
        json({
          truncated: false,
          tree: [
            { path: "README.MD", type: "blob", sha: "s1", size: 10 },
            { path: "docs/guide.mdx", type: "blob", sha: "s2", size: MB },
            { path: "notes/a b.txt", type: "blob", sha: "s3", size: 5 },
            { path: "docs/huge.md", type: "blob", sha: "s4", size: MB + 1 },
            { path: "src/index.ts", type: "blob", sha: "s5", size: 5 },
            { path: "docs", type: "tree", sha: "t1" }
          ]
        })
    });

    const units = await new GitHubAdapter().fetchTree({ accessToken: "ghs_install" }, "9");

    expect(units.map((u) => u.externalId)).toEqual(["9:README.MD", "9:docs/guide.mdx", "9:notes/a b.txt"]);
    expect(units[2]).toEqual({
      externalId: "9:notes/a b.txt",
      title: "notes/a b.txt",
      revision: "s3",
      parentExternalId: null,
      url: "https://github.com/acme/docs/blob/main/notes/a%20b.txt"
    });
  });

  it("fetchTree walks subtrees when the recursive tree is truncated", async () => {
    setEnv();
    const calls = mockFetch({
      [`GET ${API}/repositories/9`]: repoRoute,
      [`GET ${API}/repos/acme/docs/git/trees/main?recursive=1`]: () =>
        json({ truncated: true, tree: [{ path: "a.md", type: "blob", sha: "s1", size: 1 }] }),
      [`GET ${API}/repos/acme/docs/git/trees/main`]: () =>
        json({
          truncated: false,
          tree: [
            { path: "a.md", type: "blob", sha: "s1", size: 1 },
            { path: "docs", type: "tree", sha: "t1" }
          ]
        }),
      [`GET ${API}/repos/acme/docs/git/trees/t1`]: () =>
        json({
          truncated: false,
          tree: [
            { path: "deep.md", type: "blob", sha: "s2", size: 1 },
            { path: "skip.png", type: "blob", sha: "s3", size: 1 }
          ]
        })
    });

    const units = await new GitHubAdapter().fetchTree({ accessToken: "ghs_install" }, "9");

    expect(units.map((u) => [u.externalId, u.revision])).toEqual([
      ["9:a.md", "s1"],
      ["9:docs/deep.md", "s2"]
    ]);
    expect(calls.filter((c) => c.url.includes("/git/trees/")).length).toBe(3);
  });

  it("fetchContent decodes the base64 blob as UTF-8", async () => {
    setEnv();
    const text = "# Café\n\nnaïve ✓\n";
    const encoded = Buffer.from(text).toString("base64").replace(/(.{20})/g, "$1\n");
    mockFetch({
      [`GET ${API}/repositories/9`]: repoRoute,
      [`GET ${API}/repos/acme/docs/git/blobs/s1`]: () => json({ sha: "s1", encoding: "base64", content: encoded })
    });
    const unit: SourceUnit = {
      externalId: "9:README.md",
      title: "README.md",
      revision: "s1",
      parentExternalId: null,
      url: "https://github.com/acme/docs/blob/main/README.md"
    };

    const doc = await new GitHubAdapter().fetchContent({ accessToken: "ghs_install" }, unit);

    expect(doc).toEqual({ title: "README.md", markdown: text, url: unit.url });
  });

  it("verifyWebhook accepts a valid X-Hub-Signature-256 and rejects bad ones", () => {
    setEnv();
    const adapter = new GitHubAdapter();
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const sig = "sha256=" + createHmac("sha256", "whsec").update(body).digest("hex");
    expect(adapter.verifyWebhook({ "x-hub-signature-256": sig }, body)).toBe(true);
    expect(adapter.verifyWebhook({ "x-hub-signature-256": "sha256=deadbeef" }, body)).toBe(false);
    expect(adapter.verifyWebhook({ "x-hub-signature-256": sig }, body + " ")).toBe(false);
    expect(adapter.verifyWebhook({}, body)).toBe(false);
  });

  it("parseWebhookEvents only maps pushes to the default branch", () => {
    setEnv();
    const adapter = new GitHubAdapter();
    const push = (ref: string) => ({
      ref,
      repository: { id: 9, default_branch: "main" },
      installation: { id: 77 }
    });
    expect(adapter.parseWebhookEvents(push("refs/heads/main"))).toEqual([
      { externalWorkspaceId: "77", entityExternalId: "9" }
    ]);
    expect(adapter.parseWebhookEvents(push("refs/heads/feature"))).toEqual([]);
    expect(adapter.parseWebhookEvents(push("refs/tags/main"))).toEqual([]);
    expect(adapter.parseWebhookEvents({ action: "created", installation: { id: 77 } })).toEqual([]);
  });
});

describe("githubFetch", () => {
  it("sends GitHub headers and retries after a rate limit", async () => {
    let attempts = 0;
    const calls = mockFetch({
      [`GET ${API}/rate`]: () => {
        attempts += 1;
        if (attempts === 1) return json({ message: "secondary" }, 429, { "retry-after": "0" });
        if (attempts === 2)
          return json({ message: "limit" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "0" });
        return json({ ok: true });
      }
    });

    await expect(githubFetch<{ ok: boolean }>("/rate", "tok")).resolves.toEqual({ ok: true });
    expect(attempts).toBe(3);
    expect(calls[0].headers).toMatchObject({
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      authorization: "Bearer tok"
    });
  });

  it("throws with status and path on other errors", async () => {
    mockFetch({ [`GET ${API}/nope`]: () => json({ message: "Forbidden" }, 403) });
    await expect(githubFetch("/nope", "tok")).rejects.toThrow(/GitHub API 403 on \/nope: .*Forbidden/);
  });
});
