import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homeDir, paths, readConfig, vectorsByFor, withLock, writeConfig, type LocalConfig } from "./home.js";

const mockRename = vi.hoisted(() => vi.fn());
const takeover = vi.hoisted(() => ({ happened: Promise.resolve(), signal: () => {} }));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  renameSync: mockRename,
}));

vi.mock("proper-lockfile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("proper-lockfile")>();
  return {
    ...actual,
    lock: (file: string, options: Parameters<typeof actual.lock>[1]) =>
      actual.lock(file, {
        ...options,
        onCompromised: (error) => {
          options?.onCompromised?.(error);
          takeover.signal();
        },
      }),
  };
});

const config: LocalConfig = {
  version: 1,
  email: null,
  userId: "user-1",
  tenantId: "tenant-1",
  search: { mode: "text", vectorsBy: "deterministic", generation: 1 },
  extraction: false,
  openaiApiKey: null,
  database: { port: 5433, password: "secret" },
  server: { port: 4100 },
  migratedWith: null,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const replaceLockFolder = () => {
  rmSync(paths.lock(), { recursive: true });
  mkdirSync(paths.lock());
  const other = new Date(Date.now() - 1000);
  utimesSync(paths.lock(), other, other);
};

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  takeover.happened = new Promise<void>((resolve) => {
    takeover.signal = resolve;
  });
  mockRename.mockImplementation((await vi.importActual<typeof import("node:fs")>("node:fs")).renameSync);
  root = mkdtempSync(join(tmpdir(), "one-brain-home-"));
  previousHome = process.env.ONE_BRAIN_HOME;
  process.env.ONE_BRAIN_HOME = join(root, "home");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.ONE_BRAIN_HOME;
  else process.env.ONE_BRAIN_HOME = previousHome;
  mockRename.mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe("home folder", () => {
  it("uses ONE_BRAIN_HOME when set", () => {
    expect(homeDir()).toBe(join(root, "home"));
    expect(paths.config()).toBe(join(root, "home", "config.json"));
  });

  it("maps every path under the home folder", () => {
    const home = homeDir();
    expect(paths.pg0Bin()).toBe(join(home, "bin", "pg0"));
    expect(paths.pg0Home()).toBe(join(home, "pg0"));
    expect(paths.models()).toBe(join(home, "models"));
    expect(paths.prismaRuntime()).toBe(join(home, "runtime", "prisma"));
    expect(paths.embedRuntime()).toBe(join(home, "runtime", "embed"));
    expect(paths.logs()).toBe(join(home, "logs"));
    expect(paths.lock()).toBe(join(home, "setup.lock"));
    expect(paths.serverPid()).toBe(join(home, "server.pid"));
  });

  it("maps each search mode to its vector model", () => {
    expect(vectorsByFor("text")).toBe("deterministic");
    expect(vectorsByFor("local")).toBe("local:Xenova/all-MiniLM-L6-v2");
    expect(vectorsByFor("openai")).toBe("openai:text-embedding-3-small");
  });
});

describe("config", () => {
  it("returns null when there is no config", () => {
    expect(readConfig()).toBeNull();
  });

  it("writes config.json readable by the owner only", () => {
    writeConfig(config);
    expect(statSync(paths.config()).mode & 0o777).toBe(0o600);
    expect(statSync(homeDir()).mode & 0o777).toBe(0o700);
    expect(readConfig()).toEqual(config);
  });

  it("never leaves a half-written config when the write is interrupted", () => {
    writeConfig(config);
    mockRename.mockImplementationOnce(() => {
      throw new Error("disk gone");
    });
    expect(() => writeConfig({ ...config, userId: "user-2" })).toThrow("disk gone");
    expect(readConfig()).toEqual(config);
    expect(readdirSync(homeDir())).toEqual(["config.json"]);
  });

  it("names the config file and the home folder when config.json is damaged", () => {
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(paths.config(), "{not json");
    expect(() => readConfig()).toThrow(paths.config());
    expect(() => readConfig()).toThrow(`folder ${homeDir()}`);
  });

  it.each([
    ['{"password": hunter2secret}', "hunter"],
    ['{"openaiApiKey": sk-abc123secret}', "sk-abc"],
    ['{"email": ada@example.com}', "ada@ex"],
  ])("keeps the content of a damaged config out of the error, its stack and its cause chain: %s", (content, fragment) => {
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(paths.config(), content);
    let caught: unknown;
    try {
      readConfig();
    } catch (error) {
      caught = error;
    }
    const seen: string[] = [];
    for (let current = caught; current instanceof Error; current = current.cause) seen.push(current.message, current.stack ?? "");
    expect(seen.length).toBeGreaterThan(0);
    for (const text of seen) expect(text).not.toContain(fragment);
  });

  function errorFor(content: string): string {
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(paths.config(), content);
    try {
      readConfig();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("readConfig did not throw");
  }

  it.each(["5", "null", '{"version":"1"}'])("treats a config that is not a version 1 object as damaged: %s", (content) => {
    expect(errorFor(content)).toBe(errorFor("{not json"));
  });

  it("tells a config from a newer version apart from a damaged one", () => {
    expect(errorFor('{"version":2}')).not.toBe(errorFor("{not json"));
  });

  it("works under a home folder whose name has a space", () => {
    process.env.ONE_BRAIN_HOME = join(root, "John Smith", ".one-brain");
    writeConfig(config);
    expect(readConfig()).toEqual(config);
  });
});

describe("withLock", () => {
  it("lets only one of two callers run at a time", async () => {
    const events: string[] = [];
    const body = (name: string) => async () => {
      events.push(`${name}:start`);
      await sleep(150);
      events.push(`${name}:end`);
    };
    await Promise.all([withLock(body("a")), withLock(body("b"))]);
    expect(events[0]!.endsWith("start")).toBe(true);
    expect(events[1]).toBe(`${events[0]!.split(":")[0]}:end`);
    expect(events).toHaveLength(4);
  });

  it("takes over a lock that was left behind", async () => {
    mkdirSync(paths.lock(), { recursive: true });
    const old = new Date(Date.now() - 130_000);
    utimesSync(paths.lock(), old, old);
    const started = Date.now();
    await expect(withLock(async () => "ran")).resolves.toBe("ran");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("releases the lock when the body throws", async () => {
    await expect(withLock(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(existsSync(paths.lock())).toBe(false);
    await expect(withLock(async () => "again")).resolves.toBe("again");
  });

  it("keeps the lock while a long body is still running", async () => {
    const timing = { stale: 4000, update: 1000 };
    const events: string[] = [];
    let holderRunning: () => void = () => {};
    const holderStarted = new Promise<void>((resolve) => {
      holderRunning = resolve;
    });
    const holder = withLock(async () => {
      events.push("holder:start");
      holderRunning();
      const startedAt = Date.now();
      while (Date.now() - startedAt < timing.stale + 1000) await sleep(50);
      events.push("holder:end");
    }, timing);
    await holderStarted;
    const waiter = withLock(async () => {
      events.push("waiter:start");
    }, timing);
    await Promise.all([holder, waiter]);
    expect(events).toEqual(["holder:start", "holder:end", "waiter:start"]);
  }, 30_000);

  it("does not remove a lock that someone else now owns", async () => {
    const outcome = withLock(
      async () => {
        replaceLockFolder();
        await takeover.happened;
      },
      { stale: 2000, update: 1000 },
    );
    await expect(outcome).rejects.toThrow("Another one-brain command took over set-up. Run the command again.");
    expect(existsSync(paths.lock())).toBe(true);
  }, 30_000);

  it("reports the body's own error when the lock was also taken over", async () => {
    const outcome = withLock(
      async () => {
        replaceLockFolder();
        await takeover.happened;
        throw new Error("boom");
      },
      { stale: 2000, update: 1000 },
    );
    await expect(outcome).rejects.toThrow("boom");
  }, 30_000);

  it.skipIf(process.getuid?.() === 0)("fails at once when the home folder cannot be written", async () => {
    mkdirSync(homeDir(), { recursive: true });
    chmodSync(homeDir(), 0o500);
    const body = vi.fn(async () => "ran");
    const started = Date.now();
    try {
      await expect(withLock(body)).rejects.toMatchObject({ code: "EACCES" });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(body).not.toHaveBeenCalled();
    } finally {
      chmodSync(homeDir(), 0o700);
    }
  }, 3000);
});
