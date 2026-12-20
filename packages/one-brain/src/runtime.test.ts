import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureHome, paths } from "./home.js";
import { runPrisma } from "./runtime.js";

describe("runPrisma", () => {
  const savedHome = process.env.ONE_BRAIN_HOME;
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ob-runtime-"));
    process.env.ONE_BRAIN_HOME = join(root, ".one-brain");
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.ONE_BRAIN_HOME;
    else process.env.ONE_BRAIN_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("turns off Prisma's usage ping in the child", async () => {
    ensureHome();
    const cli = join(paths.prismaRuntime(), "node_modules", "prisma", "build");
    mkdirSync(cli, { recursive: true });
    const seen = join(root, "seen");
    writeFileSync(join(cli, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(seen)}, String(process.env.CHECKPOINT_DISABLE));`);
    await runPrisma(["generate"], {});
    expect(readFileSync(seen, "utf8")).toBe("1");
  });
});
