import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureHome, HomeRefusedError, homeDir, paths, readConfig, vectorsByFor, withLock, writeConfig, type LocalConfig } from "./home.js";

const mockRename = vi.hoisted(() => vi.fn());
const mockRead = vi.hoisted(() => vi.fn());
const mockMkdir = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());
const takeover = vi.hoisted(() => ({ happened: Promise.resolve(), signal: () => {} }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  mockRead.mockImplementation(actual.readFileSync);
  return { ...actual, renameSync: mockRename, readFileSync: mockRead, mkdirSync: mockMkdir, realpathSync: mockRealpath };
});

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
  migratedWith: null,
};

const PRIVATE_DIR_MODE = 0o700;
const LOOSE_MODE = 0o755;
const OPEN_PARENT_MODE = 0o777;
const PERMISSION_BITS = 0o777;
const CLOSED_MODE = 0o000;
const WORD_BREAK = /[\s,]+/;
const OVERLONG_NAME_BYTES = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const replaceLockFolder = () => {
  rmSync(paths.lock(), { recursive: true });
  mkdirSync(paths.lock());
  const other = new Date(Date.now() - 1000);
  utimesSync(paths.lock(), other, other);
};

let root: string;
let previousHome: string | undefined;
let realFs: typeof import("node:fs");

function danglingLink(name: string): string {
  const link = join(root, name);
  symlinkSync(join(root, `${name}-target`), link);
  return link;
}

function linkLoop(name: string): string {
  const link = join(root, name);
  symlinkSync(link, `${link}-back`);
  symlinkSync(`${link}-back`, link);
  return link;
}

function namedParent(parent: string): { home: string; named: string } {
  return { home: join(parent, "home"), named: parent };
}

function namedItself(home: string): { home: string; named: string } {
  return { home, named: home };
}

function refusal(): HomeRefusedError {
  try {
    ensureHome();
  } catch (error) {
    if (error instanceof HomeRefusedError) return error;
    throw error;
  }
  throw new Error("the home was not refused");
}

function namesInRefusal(): string[] {
  return refusal().message.split(WORD_BREAK);
}

function systemError(code: string): Error {
  return Object.assign(new Error(`${code}: the system's reason`), { code });
}

function plainFile(name: string): string {
  const file = join(root, name);
  writeFileSync(file, "");
  return file;
}

beforeEach(async () => {
  takeover.happened = new Promise<void>((resolve) => {
    takeover.signal = resolve;
  });
  realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  mockRename.mockImplementation(realFs.renameSync);
  mockMkdir.mockImplementation(realFs.mkdirSync);
  mockRealpath.mockImplementation(realFs.realpathSync);
  root = mkdtempSync(join(tmpdir(), "one-brain-home-"));
  previousHome = process.env.ONE_BRAIN_HOME;
  process.env.ONE_BRAIN_HOME = join(root, "home");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.ONE_BRAIN_HOME;
  else process.env.ONE_BRAIN_HOME = previousHome;
  mockRename.mockReset();
  mockMkdir.mockReset();
  mockRealpath.mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe("home folder", () => {
  it("uses ONE_BRAIN_HOME when set", () => {
    expect(homeDir()).toBe(join(realpathSync(root), "home"));
    expect(paths.config()).toBe(join(realpathSync(root), "home", "config.json"));
  });

  it("builds every path from the checked real home when the home is a symlink", () => {
    const target = join(root, "target");
    mkdirSync(target, { mode: PRIVATE_DIR_MODE });
    process.env.ONE_BRAIN_HOME = join(root, "link");
    symlinkSync(target, process.env.ONE_BRAIN_HOME);
    const real = realpathSync(target);
    writeFileSync(join(target, "7.s"), "");
    const { bindName, bindNames, ...plain } = paths;
    const built = [...Object.values(plain).map((path) => path()), bindName(1), ...bindNames()];
    expect(built).toContain(join(real, "7.s"));
    for (const path of built) expect(path.startsWith(`${real}/`), path).toBe(true);
  });

  it("refuses to read the config through a symlink to a folder other users can open", () => {
    const loose = join(root, "loose");
    mkdirSync(loose, { mode: PRIVATE_DIR_MODE });
    writeFileSync(join(loose, "config.json"), JSON.stringify(config));
    chmodSync(loose, LOOSE_MODE);
    process.env.ONE_BRAIN_HOME = join(root, "link-loose");
    symlinkSync(loose, process.env.ONE_BRAIN_HOME);
    expect(() => readConfig()).toThrow(HomeRefusedError);
  });

  it("refuses a first setup inside a folder other users can write to, and creates nothing", () => {
    const parent = join(root, "shared");
    mkdirSync(parent);
    chmodSync(parent, OPEN_PARENT_MODE);
    process.env.ONE_BRAIN_HOME = join(parent, "home");
    expect(() => ensureHome()).toThrow(HomeRefusedError);
    expect(() => writeConfig(config)).toThrow(HomeRefusedError);
    expect(readdirSync(parent)).toEqual([]);
  });

  it("refuses a home that is a symlink to a missing folder, and opens no file through it", () => {
    const link = danglingLink("planted");
    process.env.ONE_BRAIN_HOME = link;
    mockRead.mockClear();
    expect(() => readConfig()).toThrow(HomeRefusedError);
    expect(() => readConfig()).toThrow(link);
    expect(mockRead).not.toHaveBeenCalled();
    expect(() => writeConfig(config)).toThrow(HomeRefusedError);
    expect(readdirSync(root)).toEqual(["planted"]);
  });

  it("refuses a name that appears at the home path between the missing check and the create, and opens nothing under it", () => {
    const planted = join(root, "planted");
    mkdirSync(planted, { mode: PRIVATE_DIR_MODE });
    writeFileSync(join(planted, "config.json"), JSON.stringify(config));
    const home = join(root, "home");
    mockMkdir.mockImplementationOnce((...create: Parameters<typeof mkdirSync>) => {
      symlinkSync(planted, home);
      return realFs.mkdirSync(...create);
    });
    mockRead.mockClear();
    expect(() => readConfig()).toThrow(HomeRefusedError);
    expect(mockRead).not.toHaveBeenCalled();
    expect(readdirSync(planted)).toEqual(["config.json"]);
  });

  it("refuses a home whose path changes while it is being resolved", () => {
    mockRealpath.mockImplementationOnce(() => {
      throw systemError("EINVAL");
    });
    expect(() => readConfig()).toThrow(HomeRefusedError);
  });

  it("uses the default home, checked, when ONE_BRAIN_HOME is empty, and reads nothing from the current folder", async () => {
    const savedUserHome = process.env.HOME;
    process.env.HOME = root;
    process.env.ONE_BRAIN_HOME = "";
    vi.resetModules();
    try {
      const fresh = await import("./home.js");
      mockRead.mockClear();
      expect(fresh.readConfig()).toBeNull();
      const home = join(realpathSync(root), ".one-brain");
      expect(fresh.homeDir()).toBe(home);
      expect(statSync(home).mode & PERMISSION_BITS).toBe(PRIVATE_DIR_MODE);
      expect(mockRead.mock.calls.map(([path]) => path)).toEqual([join(home, "config.json")]);
    } finally {
      process.env.HOME = savedUserHome;
    }
  });

  it.each([
    {
      name: "a read-only file system",
      code: "EROFS",
      arrange: () =>
        mockMkdir.mockImplementationOnce(() => {
          throw systemError("EROFS");
        }),
    },
    {
      name: "a name the file system finds too long",
      code: "ENAMETOOLONG",
      arrange: () => {
        process.env.ONE_BRAIN_HOME = join(root, "x".repeat(OVERLONG_NAME_BYTES));
      },
    },
  ])("refuses with the system's reason, naming the folder, when the home cannot be made or checked: $name", ({ code, arrange }) => {
    arrange();
    const refused = refusal();
    const reason = refused.cause instanceof Error ? refused.cause.message : "";
    expect(refused.cause).toMatchObject({ code });
    expect(reason).not.toBe("");
    expect(refused.message).toContain(reason);
    expect(refused.message).toContain(process.env.ONE_BRAIN_HOME);
  });

  it("carries on when another one-brain command creates the home at the same moment", () => {
    const home = join(root, "home");
    mockMkdir.mockImplementationOnce((...create: Parameters<typeof mkdirSync>) => {
      realFs.mkdirSync(home, { mode: PRIVATE_DIR_MODE });
      return realFs.mkdirSync(...create);
    });
    expect(homeDir()).toBe(realpathSync(home));
  });

  it("creates a missing home private to the person, checks it, and does not create again on the next use", () => {
    const home = homeDir();
    expect(home).toBe(join(realpathSync(root), "home"));
    expect(statSync(home).mode & PERMISSION_BITS).toBe(PRIVATE_DIR_MODE);
    mockMkdir.mockClear();
    expect(homeDir()).toBe(home);
    expect(readConfig()).toBeNull();
    expect(mockMkdir).not.toHaveBeenCalled();
  });

  it("creates a missing home two levels deep under a private folder, with both levels private", () => {
    process.env.ONE_BRAIN_HOME = join(root, "new", "home");
    expect(readConfig()).toBeNull();
    for (const level of [join(root, "new"), process.env.ONE_BRAIN_HOME]) expect(statSync(level).mode & PERMISSION_BITS).toBe(PRIVATE_DIR_MODE);
  });

  it.each([
    { name: "under a symlink to a missing folder", build: () => namedParent(danglingLink("gone")) },
    { name: "a symlink loop", build: () => namedItself(linkLoop("loop")) },
    { name: "under a symlink loop", build: () => namedParent(linkLoop("loop")) },
    { name: "under a file", build: () => namedParent(plainFile("file")) },
    { name: "two levels under a file", build: () => ({ home: join(plainFile("f"), "d", "h"), named: join(root, "f") }) },
  ])("refuses a home path that cannot lead to a folder, names the entry at fault and creates nothing: $name", ({ build }) => {
    const { home, named } = build();
    const before = readdirSync(root);
    process.env.ONE_BRAIN_HOME = home;
    expect(() => readConfig()).toThrow(HomeRefusedError);
    expect(namesInRefusal()).toContain(named);
    expect(readdirSync(root)).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)("refuses a home under a folder the person cannot open, and names that folder", () => {
    const closed = join(root, "closed");
    mkdirSync(closed, { mode: CLOSED_MODE });
    process.env.ONE_BRAIN_HOME = join(closed, "home");
    try {
      expect(() => readConfig()).toThrow(HomeRefusedError);
      expect(namesInRefusal()).toContain(closed);
    } finally {
      chmodSync(closed, PRIVATE_DIR_MODE);
    }
  });

  it("creates a new home private to the person on first setup and carries on", () => {
    process.env.ONE_BRAIN_HOME = join(root, "new", "home");
    writeConfig(config);
    expect(statSync(process.env.ONE_BRAIN_HOME).mode & PERMISSION_BITS).toBe(PRIVATE_DIR_MODE);
    expect(readConfig()).toEqual(config);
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
    ensureHome();
    expect(paths.serverSocket()).toBe(join(realpathSync(home), "server.sock"));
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

  it("drops the server port an earlier build saved when the config is written again", () => {
    ensureHome();
    writeFileSync(paths.config(), JSON.stringify({ ...config, server: { port: 4100 } }));
    const saved = readConfig();
    expect(saved).toMatchObject(config);
    if (saved) writeConfig(saved);
    expect(JSON.parse(readFileSync(paths.config(), "utf8"))).toEqual(config);
  });

  it("names the config file and the home folder when config.json is damaged", () => {
    ensureHome();
    writeFileSync(paths.config(), "{not json");
    expect(() => readConfig()).toThrow(paths.config());
    expect(() => readConfig()).toThrow(`folder ${homeDir()}`);
  });

  it.each([
    ['{"password": hunter2secret}', "hunter"],
    ['{"openaiApiKey": sk-abc123secret}', "sk-abc"],
    ['{"email": ada@example.com}', "ada@ex"],
  ])("keeps the content of a damaged config out of the error, its stack and its cause chain: %s", (content, fragment) => {
    ensureHome();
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
    ensureHome();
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
    process.env.ONE_BRAIN_HOME = join(root, "John Smith");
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
    ensureHome();
    mkdirSync(paths.lock());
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
    ensureHome();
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
