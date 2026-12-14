import { describe, expect, it, vi } from "vitest";
import { isAccessSessionActive } from "./session.js";

describe("isAccessSessionActive", () => {
  it("checks one query and lets a revoked family row win over an active row", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { revokedAt: null, expiresAt: new Date(Date.now() + 60_000) },
      { revokedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) }
    ]);
    expect(await isAccessSessionActive({ refreshToken: { findMany } } as never, "user", "session")).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("accepts a live family and rejects an expired family", async () => {
    const findMany = vi.fn().mockResolvedValueOnce([
      { revokedAt: null, expiresAt: new Date(Date.now() + 60_000) }
    ]).mockResolvedValueOnce([
      { revokedAt: null, expiresAt: new Date(Date.now() - 1000) }
    ]);
    const db = { refreshToken: { findMany } } as never;
    expect(await isAccessSessionActive(db, "user", "session")).toBe(true);
    expect(await isAccessSessionActive(db, "user", "session")).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
