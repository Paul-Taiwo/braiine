import { ConnectorAuthError } from "../registry.js";

const CONFLUENCE_GATEWAY = "https://api.atlassian.com/ex/confluence";
const MIN_INTERVAL_MS = 100;
const DEFAULT_RETRY_AFTER_S = 2;

let lastRequestAt = 0;

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

export async function confluenceFetch<T>(cloudId: string, path: string, accessToken: string): Promise<T> {
  await throttle();
  const res = await fetch(`${CONFLUENCE_GATEWAY}/${cloudId}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }
  });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after") ?? DEFAULT_RETRY_AFTER_S);
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return confluenceFetch(cloudId, path, accessToken);
  }
  if (!res.ok) {
    const message = `Confluence API ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`;
    throw res.status === 401 ? new ConnectorAuthError(message) : new Error(message);
  }
  return (await res.json()) as T;
}
