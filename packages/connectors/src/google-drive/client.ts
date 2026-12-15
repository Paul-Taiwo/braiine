import { ConnectorAuthError } from "../registry.js";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const MIN_INTERVAL_MS = 100;
const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 32_000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

interface DriveErrorBody {
  error?: { errors?: { reason?: string }[] };
}

let lastRequestAt = 0;

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

function isRateLimited(res: Response, body: string): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403 || !res.headers.get("content-type")?.includes("application/json")) return false;
  const parsed = JSON.parse(body) as DriveErrorBody;
  return (parsed.error?.errors ?? []).some((e) => RATE_LIMIT_REASONS.has(e.reason ?? ""));
}

function backoffMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 1000, MAX_BACKOFF_MS);
}

export async function driveFetchText(path: string, accessToken: string, attempt = 0): Promise<string> {
  await throttle();
  const res = await fetch(`${DRIVE_API}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  const body = await res.text();
  if (res.ok) return body;
  if (attempt < MAX_RETRIES && isRateLimited(res, body)) {
    await new Promise((r) => setTimeout(r, backoffMs(attempt)));
    return driveFetchText(path, accessToken, attempt + 1);
  }
  const message = `Google Drive API ${res.status} on ${path}: ${body.slice(0, 300)}`;
  throw res.status === 401 ? new ConnectorAuthError(message) : new Error(message);
}

export async function driveFetch<T>(path: string, accessToken: string): Promise<T> {
  return JSON.parse(await driveFetchText(path, accessToken)) as T;
}
