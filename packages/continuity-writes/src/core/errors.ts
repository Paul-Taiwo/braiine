

export class ContinuityWriteError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function formatContinuityError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && code.length > 0 && !message.startsWith(`${code}:`)
    ? `${code}: ${message}` : message;
}
