import { ConnectorAuthError } from "../registry.js";

const LINEAR_API = "https://api.linear.app/graphql";
const REQUESTS_PER_HOUR = 5000;
const MIN_INTERVAL_MS = Math.ceil(3_600_000 / REQUESTS_PER_HOUR);
const DEFAULT_RETRY_MS = 2000;

let lastRequestAt = 0;

interface LinearGraphQLError {
  message?: string;
  extensions?: { code?: string; type?: string };
}

interface LinearResponse<T> {
  data?: T;
  errors?: LinearGraphQLError[];
}

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

function parseResponse<T>(text: string): LinearResponse<T> {
  try {
    return JSON.parse(text) as LinearResponse<T>;
  } catch {
    return {};
  }
}

function retryDelayMs(headers: Headers): number {
  const retryAfter = Number(headers.get("retry-after"));
  if (retryAfter > 0) return retryAfter * 1000;
  const resetAt = Number(headers.get("x-ratelimit-requests-reset"));
  if (resetAt > 0) return Math.max(resetAt - Date.now(), 0);
  return DEFAULT_RETRY_MS;
}

function isAuthError(error: LinearGraphQLError): boolean {
  return error.extensions?.code === "AUTHENTICATION_ERROR" || error.extensions?.type === "authentication error";
}

export async function linearQuery<T>(
  operation: string,
  query: string,
  variables: Record<string, unknown>,
  accessToken: string
): Promise<T> {
  await throttle();
  const res = await fetch(LINEAR_API, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables })
  });
  const text = await res.text();
  const body = parseResponse<T>(text);
  const errors = body.errors ?? [];
  if (res.status === 429 || errors.some((e) => e.extensions?.code === "RATELIMITED")) {
    await new Promise((r) => setTimeout(r, retryDelayMs(res.headers)));
    return linearQuery(operation, query, variables, accessToken);
  }
  const status = errors.some(isAuthError) ? 401 : res.status;
  if (!res.ok || errors.length > 0 || !body.data) {
    const message = `Linear API ${status} on ${operation}: ${text.slice(0, 300)}`;
    throw status === 401 ? new ConnectorAuthError(message) : new Error(message);
  }
  return body.data;
}
