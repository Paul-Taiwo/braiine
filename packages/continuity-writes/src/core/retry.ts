import { Prisma } from "@prisma/client";
import { ContinuityWriteError } from "./errors.js";

function errorCode(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") return error.meta?.code;
  return (error as { code?: unknown } | null)?.code;
}

export function retryable(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") return true;
  const code = errorCode(error);
  return code === "40P01" || code === "40001" || code === "P2034";
}

export async function withRetry<T>(run: () => Promise<T>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "P2028") {
        throw new ContinuityWriteError("TEMPORARY_UNAVAILABLE", "The write timed out; retry with the same operationId");
      }
      if (!retryable(error) || attempt === 2) throw error;
    }
  }
  throw new ContinuityWriteError("RETRY_EXHAUSTED", message);
}
