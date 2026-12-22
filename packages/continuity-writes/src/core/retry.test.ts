import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { retryable } from "./retry.js";

function rawQueryError(meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError("Raw query failed", {
    code: "P2010", clientVersion: Prisma.prismaVersion.client, meta });
}

describe("retryable", () => {
  it("retries a raw query deadlock or serialization failure", () => {
    expect(retryable(rawQueryError({ code: "40P01", message: "ERROR: deadlock detected" }))).toBe(true);
    expect(retryable(rawQueryError({ code: "40001", message: "ERROR: could not serialize access" }))).toBe(true);
  });

  it("does not retry any other raw query failure", () => {
    expect(retryable(rawQueryError({ code: "23505", message: "ERROR: duplicate key value" }))).toBe(false);
    expect(retryable(rawQueryError())).toBe(false);
  });

  it("still retries the errors it accepted before", () => {
    expect(retryable(new Prisma.PrismaClientKnownRequestError("Write conflict", {
      code: "P2034", clientVersion: Prisma.prismaVersion.client }))).toBe(true);
    expect(retryable(Object.assign(new Error("deadlock detected"), { code: "40P01" }))).toBe(true);
    expect(retryable(Object.assign(new Error("could not serialize access"), { code: "40001" }))).toBe(true);
  });
});
