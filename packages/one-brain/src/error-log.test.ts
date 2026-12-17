import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logError, logLine, redactSecrets } from "./error-log.js";
import { homeDir, paths } from "./home.js";

const PNPM_PATH = "at load (/app/node_modules/.pnpm/zod@3.23.8/node_modules/zod/index.js:10:5)";

describe("the error log", () => {
  const savedHome = process.env.ONE_BRAIN_HOME;
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "one-brain-log-"));
    process.env.ONE_BRAIN_HOME = join(root, ".one-brain");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.ONE_BRAIN_HOME;
    else process.env.ONE_BRAIN_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the password, the key and the email out of the file, in the message and in the cause", () => {
    const secret = "postgresql://onebrain:hunter2secret@127.0.0.1:5999/onebrain sk-abc123secret ada@example.com";
    logError("test.log", new Error(`failed: ${secret}`, { cause: new Error(`inner: ${secret}`) }));
    const text = readFileSync(join(paths.logs(), "test.log"), "utf8");
    for (const part of ["hunter2secret", "sk-abc123secret", "ada@example.com"]) expect(text).not.toContain(part);
    expect(text).toContain("127.0.0.1:5999");
  });

  it("writes a package path from a stack unchanged", () => {
    const error = new Error("boom");
    error.stack = `Error: boom\n    ${PNPM_PATH}`;
    logError("test.log", error);
    expect(readFileSync(join(paths.logs(), "test.log"), "utf8")).toContain(PNPM_PATH);
  });

  it("redacts the sentence printed to the terminal in the same way", () => {
    const printed = redactSecrets("failed: postgresql://onebrain:hunter2secret@127.0.0.1:5999/onebrain");
    expect(printed).not.toContain("hunter2secret");
    expect(printed).toContain("127.0.0.1:5999");
  });

  it("does not throw when the log cannot be written, and says so on standard error only", () => {
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(paths.logs(), "not a folder");
    const errors: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });
    expect(() => logLine("test.log", "anything")).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(stdout).not.toHaveBeenCalled();
  });
});
