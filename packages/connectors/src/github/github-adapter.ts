import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";
import { ConnectorAuthError, TOKEN_REQUEST_TIMEOUT_MS } from "../registry.js";
import { GitHubApiError, githubFetch } from "./client.js";

const PER_PAGE = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const SYNCED_FILE = /\.(md|mdx|txt)$/i;
const APP_JWT_BACKDATE_S = 60;
const APP_JWT_TTL_S = 540;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

interface GitHubInstallation {
  id: number;
  account: { login: string; id: number; type: string } | null;
}

interface GitHubRepo {
  id: number;
  full_name: string;
  default_branch: string;
  html_url: string;
}

interface GitHubTreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

interface GitHubTree {
  tree: GitHubTreeEntry[];
  truncated: boolean;
}

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function appJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: now - APP_JWT_BACKDATE_S, exp: now + APP_JWT_TTL_S, iss: env("GITHUB_APP_ID") })
  );
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(env("GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n"), "base64url");
  return `${header}.${payload}.${signature}`;
}

async function mintInstallationToken(installationId: string): Promise<ConnectorCredentials> {
  const data = await githubFetch<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`,
    appJwt(),
    { method: "POST", signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS) }
  );
  return { accessToken: data.token, expiresAt: Date.parse(data.expires_at), installationId };
}

function installationIdOf(creds: ConnectorCredentials): string {
  const id = creds.installationId;
  if (typeof id !== "string" || !id) throw new ConnectorAuthError("GitHub credentials have no installationId");
  return id;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function isSyncedFile(entry: GitHubTreeEntry): boolean {
  return entry.type === "blob" && SYNCED_FILE.test(entry.path) && (entry.size ?? 0) <= MAX_FILE_BYTES;
}

function repoIdOf(unit: SourceUnit): string {
  return unit.externalId.slice(0, unit.externalId.indexOf(":"));
}

export class GitHubAdapter implements ConnectorAdapter {
  readonly kind = "github";
  readonly requiredEnv = [
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_WEBHOOK_SECRET"
  ] as const;

  buildAuthUrl(state: string): string {
    const url = new URL(`https://github.com/apps/${encodeURIComponent(env("GITHUB_APP_SLUG"))}/installations/new`);
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCode(code: string, query: Readonly<Record<string, string>> = {}) {
    const installationId = query.installation_id;
    if (!installationId) throw new Error("GitHub callback is missing installation_id");

    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: env("GITHUB_APP_CLIENT_ID"),
        client_secret: env("GITHUB_APP_CLIENT_SECRET"),
        code
      })
    });
    const body = await res.text();
    const data = (res.ok ? JSON.parse(body) : {}) as { access_token?: string; error?: string };
    if (!data.access_token) {
      throw new Error(`GitHub OAuth exchange failed (${res.status}): ${body.slice(0, 300)}`);
    }

    const installation = await this.findUserInstallation(data.access_token, installationId);
    if (!installation) throw new Error(`GitHub installation ${installationId} is not accessible to this user`);
    if (!(await this.ownsInstallation(data.access_token, installation))) {
      throw new Error("Only the GitHub account owner or an organization admin can connect this installation");
    }

    return {
      credentials: await mintInstallationToken(installationId),
      externalWorkspaceId: String(installation.id),
      externalWorkspaceName: installation.account?.login ?? "GitHub installation"
    };
  }

  async refreshCredentials(creds: ConnectorCredentials): Promise<ConnectorCredentials> {
    try {
      return await mintInstallationToken(installationIdOf(creds));
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 404 || err.status === 401)) {
        throw new ConnectorAuthError(err.message);
      }
      throw err;
    }
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const candidates: RootCandidate[] = [];
    for (let page = 1; ; page++) {
      const data = await githubFetch<{ repositories: GitHubRepo[] }>(
        `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
        creds.accessToken
      );
      for (const repo of data.repositories) {
        candidates.push({ externalId: String(repo.id), title: repo.full_name, rootType: "repo", url: repo.html_url });
      }
      if (data.repositories.length < PER_PAGE) return candidates;
    }
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const repo = await githubFetch<GitHubRepo>(`/repositories/${rootExternalId}`, creds.accessToken);
    const treesPath = `/repos/${repo.full_name}/git/trees`;
    const branch = encodeURIComponent(repo.default_branch);

    const recursive = await githubFetch<GitHubTree>(`${treesPath}/${branch}?recursive=1`, creds.accessToken);
    const files = recursive.truncated
      ? await this.walkTree(creds, treesPath, branch)
      : recursive.tree.filter(isSyncedFile);

    return files.map((file) => ({
      externalId: `${rootExternalId}:${file.path}`,
      title: file.path,
      revision: file.sha,
      parentExternalId: null,
      url: `${repo.html_url}/blob/${encodePath(repo.default_branch)}/${encodePath(file.path)}`
    }));
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    const repo = await githubFetch<GitHubRepo>(`/repositories/${repoIdOf(unit)}`, creds.accessToken);
    const blob = await githubFetch<{ content: string }>(
      `/repos/${repo.full_name}/git/blobs/${unit.revision}`,
      creds.accessToken
    );
    return { title: unit.title, markdown: Buffer.from(blob.content, "base64").toString("utf8"), url: unit.url };
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean {
    const signature = headers["x-hub-signature-256"];
    if (!signature) return false;
    const expected = "sha256=" + createHmac("sha256", env("GITHUB_WEBHOOK_SECRET")).update(rawBody).digest("hex");
    if (expected.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as {
      ref?: string;
      repository?: { id?: number; default_branch?: string };
      installation?: { id?: number };
    };
    if (!p?.repository?.id || !p.repository.default_branch || !p.installation?.id) return [];
    if (p.ref !== `refs/heads/${p.repository.default_branch}`) return [];
    return [{ externalWorkspaceId: String(p.installation.id), entityExternalId: String(p.repository.id) }];
  }

  private async findUserInstallation(userToken: string, installationId: string): Promise<GitHubInstallation | null> {
    for (let page = 1; ; page++) {
      const data = await githubFetch<{ installations: GitHubInstallation[] }>(
        `/user/installations?per_page=${PER_PAGE}&page=${page}`,
        userToken
      );
      const match = data.installations.find((i) => String(i.id) === installationId);
      if (match) return match;
      if (data.installations.length < PER_PAGE) return null;
    }
  }

  private async ownsInstallation(userToken: string, installation: GitHubInstallation): Promise<boolean> {
    const account = installation.account;
    if (!account) return false;
    if (account.type === "User") {
      const user = await githubFetch<{ id: number }>("/user", userToken);
      return user.id === account.id;
    }
    const membership = await githubFetch<{ state: string; role: string }>(
      `/user/memberships/orgs/${encodeURIComponent(account.login)}`,
      userToken
    );
    return membership.state === "active" && membership.role === "admin";
  }

  private async walkTree(creds: ConnectorCredentials, treesPath: string, rootRef: string): Promise<GitHubTreeEntry[]> {
    const files: GitHubTreeEntry[] = [];
    const queue = [{ ref: rootRef, prefix: "" }];
    while (queue.length > 0) {
      const { ref, prefix } = queue.shift()!;
      const tree = await githubFetch<GitHubTree>(`${treesPath}/${ref}`, creds.accessToken);
      if (tree.truncated) throw new Error(`GitHub tree ${prefix || "/"} is too large to list completely`);
      for (const entry of tree.tree) {
        const path = `${prefix}${entry.path}`;
        if (entry.type === "tree") queue.push({ ref: entry.sha, prefix: `${path}/` });
        else if (isSyncedFile({ ...entry, path })) files.push({ ...entry, path });
      }
    }
    return files;
  }
}
