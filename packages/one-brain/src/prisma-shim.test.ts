import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const shimPath = resolve(__dirname, "prisma-shim.cjs");
const requireShim = createRequire(__filename);
const MISSING_CLIENT_MESSAGE = "The database client is not installed. Run: one-brain setup";

function loadShim(): unknown {
  delete requireShim.cache[shimPath];
  return requireShim(shimPath);
}

describe("prisma shim", () => {
  let runtime = "";

  beforeEach(() => {
    runtime = mkdtempSync(join(tmpdir(), "one-brain-shim-"));
  });

  afterEach(() => {
    delete process.env.ONE_BRAIN_PRISMA_RUNTIME;
    rmSync(runtime, { recursive: true, force: true });
  });

  it("throws the setup message when the runtime variable is unset", () => {
    delete process.env.ONE_BRAIN_PRISMA_RUNTIME;
    expect(loadShim).toThrow(MISSING_CLIENT_MESSAGE);
  });

  it("throws the setup message with the original error as cause when the client is missing", () => {
    process.env.ONE_BRAIN_PRISMA_RUNTIME = runtime;
    let thrown: unknown;
    try {
      loadShim();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(MISSING_CLIENT_MESSAGE);
    expect((thrown as Error).cause).toBeInstanceOf(Error);
  });

  it("returns the exports of the client installed in the runtime folder", () => {
    const clientDir = join(runtime, "node_modules", "@prisma", "client");
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, "index.js"), "module.exports = { PrismaClient: 'fake' };");
    process.env.ONE_BRAIN_PRISMA_RUNTIME = runtime;
    expect(loadShim()).toEqual({ PrismaClient: "fake" });
  });
});
