import type { DriverResult } from "./fixture.js";

const DENIED_CODES = new Set(["UNAUTHORIZED_SCOPE", "INSUFFICIENT_PERMISSIONS", "TENANT_MISMATCH", "POLICY_DENIED",
  "INVALID_SCOPE"]);
const CONFLICT_CODES = new Set(["VERSION_CONFLICT", "IDEMPOTENCY_CONFLICT", "STALE_FACT_WRITE", "PROJECTION_UNCERTAIN",
  "FACT_LINK_SCOPE_CONFLICT", "EXPECTED_REVISION_REQUIRED", "P2002"]);

function errorFields(error: unknown): { code: string | null; status: number | null; message: string } {
  if (typeof error !== "object" || error === null) return { code: null, status: null, message: String(error) };
  const record = error as { code?: unknown; status?: unknown; getStatus?: unknown; getResponse?: unknown; message?: unknown };
  const status = typeof record.getStatus === "function" ? Number((record.getStatus as () => number).call(error))
    : typeof record.status === "number" ? record.status : null;
  const response = typeof record.getResponse === "function" ? (record.getResponse as () => unknown).call(error) : null;
  const code = typeof record.code === "string" ? record.code
    : typeof response === "object" && response !== null && typeof (response as { code?: unknown }).code === "string"
      ? (response as { code: string }).code : null;
  return { code, status,
    message: typeof record.message === "string" ? record.message : String(error) };
}

export function classifyError(error: unknown): DriverResult {
  const { code, status, message } = errorFields(error);
  const prefix = message.split(":")[0];
  if ((code && DENIED_CODES.has(code)) || DENIED_CODES.has(prefix) || status === 401 || status === 403 || status === 404) {
    return { outcome: "denied", note: message };
  }
  if ((code && CONFLICT_CODES.has(code)) || CONFLICT_CODES.has(prefix) || status === 409) {
    return { outcome: "conflict", note: message };
  }
  if (code === "INVALID_OPERATION" || prefix === "INVALID_OPERATION") return { outcome: "invalid", note: message };
  if (status === 400) return { outcome: "unsupported", note: message };
  throw error;
}

export function classifyStatus(status: number, body: string): DriverResult {
  if (status >= 200 && status < 300) return { outcome: "ok", note: null };
  if (status === 401 || status === 403 || status === 404) return { outcome: "denied", note: body };
  if (status === 409) return { outcome: "conflict", note: body };
  if (status === 400) return { outcome: "unsupported", note: body };
  throw new Error(`Unexpected ingest response ${status}: ${body}`);
}

export async function attempt(action: () => Promise<unknown>, note: string | null = null): Promise<DriverResult> {
  try {
    await action();
    return { outcome: "ok", note };
  } catch (error) {
    const result = classifyError(error);
    return { ...result, note: note ? `${note}; ${result.note}` : result.note };
  }
}
