import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paths } from "./home.js";
import { PG0_SHA256 } from "./pg0-checksums.js";
import { ensurePg0, findFreePort, pg0AssetName, pg0Running, startPg0, stopPg0, detectLibc } from "./pg0.js";
import { ensurePrismaRuntime } from "./runtime.js";

const PRIVATE_DIR_MODE = 0o700;

describe.skipIf(process.env.ONE_BRAIN_E2E !== "1")("pg0 and the runtimes", () => {
  let tmp = "";
  let previousHome: string | undefined;
  let previousPg0Home: string | undefined;
  const password = "e2e-password";

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "ob-pg0-e2e-"));
    previousHome = process.env.ONE_BRAIN_HOME;
    previousPg0Home = process.env.PG0_HOME;
    process.env.ONE_BRAIN_HOME = join(tmp, "John Smith");
    delete process.env.PG0_HOME;
    mkdirSync(process.env.ONE_BRAIN_HOME, { recursive: true, mode: PRIVATE_DIR_MODE });
  });

  afterAll(async () => {
    try {
      if (existsSync(paths.pg0Bin())) await stopPg0();
    } finally {
      if (previousHome === undefined) delete process.env.ONE_BRAIN_HOME;
      else process.env.ONE_BRAIN_HOME = previousHome;
      if (previousPg0Home !== undefined) process.env.PG0_HOME = previousPg0Home;
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("downloads the real pg0 and its checksum matches", async () => {
    const bin = await ensurePg0();
    expect(bin).toBe(paths.pg0Bin());
    expect(existsSync(bin)).toBe(true);
    const sha = createHash("sha256").update(readFileSync(bin)).digest("hex");
    expect(sha).toBe(PG0_SHA256[pg0AssetName(process.platform, process.arch, detectLibc())]);
  });

  it("starts, reports running, and stops, in a home folder with a space in its path", async () => {
    const port = await findFreePort();
    await startPg0(port, password);
    expect(await pg0Running()).toBe(true);
    await stopPg0();
    expect(await pg0Running()).toBe(false);
  });

  it("treats a second start as success", async () => {
    const port = await findFreePort();
    await startPg0(port, password);
    await expect(startPg0(port, password)).resolves.toBeUndefined();
    expect(await pg0Running()).toBe(true);
  });

  it("installs the Prisma runtime and generates the client in the home folder with a space in its path", async () => {
    await ensurePrismaRuntime();
    const client = join(paths.prismaRuntime(), "node_modules", ".prisma", "client");
    expect(existsSync(join(client, "index.js"))).toBe(true);
    expect(readFileSync(join(client, "schema.prisma"), "utf8")).toContain("model ");
  });
});
