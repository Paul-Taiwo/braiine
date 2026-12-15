import { ConnectorAuthError } from "../registry.js";

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const MIN_INTERVAL_MS = 340; // ≈3 req/s — Notion's documented average rate limit

let lastRequestAt = 0;

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

export async function notionFetch<T>(path: string, accessToken: string, init: RequestInit = {}): Promise<T> {
  await throttle();
  const res = await fetch(`${NOTION_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init.headers ?? {})
    }
  });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after") ?? "2");
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return notionFetch(path, accessToken, init);
  }
  if (!res.ok) {
    const message = `Notion API ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`;
    throw res.status === 401 ? new ConnectorAuthError(message) : new Error(message);
  }
  return (await res.json()) as T;
}

export { NOTION_API, NOTION_VERSION };
