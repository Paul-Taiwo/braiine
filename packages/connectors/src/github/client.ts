import { ConnectorAuthError } from "../registry.js";

const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    path: string,
    body: string
  ) {
    super(`GitHub API ${status} on ${path}: ${body.slice(0, 300)}`);
  }
}

function rateLimitWaitMs(res: Response): number | null {
  const limited = res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
  if (!limited) return null;
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter !== null) return Number(retryAfter) * 1000;
  const reset = res.headers.get("x-ratelimit-reset");
  if (reset !== null) return Math.max(0, Number(reset) * 1000 - Date.now());
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

export async function githubFetch<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      ...(init.headers ?? {})
    }
  });
  const wait = rateLimitWaitMs(res);
  if (wait !== null) {
    await new Promise((r) => setTimeout(r, wait));
    return githubFetch(path, token, init);
  }
  if (res.status === 401) throw new ConnectorAuthError(new GitHubApiError(401, path, await res.text()).message);
  if (!res.ok) throw new GitHubApiError(res.status, path, await res.text());
  return (await res.json()) as T;
}
