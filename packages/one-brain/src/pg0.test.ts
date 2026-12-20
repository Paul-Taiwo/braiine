import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureHome, paths } from "./home.js";
import { detectLibc, ensurePg0, findFreePort, pg0AssetName, pg0Running, startPg0, stopPg0 } from "./pg0.js";
import { installRuntime } from "./runtime.js";

const fake = Buffer.alloc(200_000, 7);
const fakeSha = createHash("sha256").update(fake).digest("hex");

let root: string;
let previousHome: string | undefined;
let server: Server;
let requests: number;
let baseUrl: string;

async function serve(handler: Parameters<typeof createServer>[1]): Promise<void> {
  server = createServer((req, res) => {
    requests += 1;
    handler?.(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "one-brain-pg0-"));
  previousHome = process.env.ONE_BRAIN_HOME;
  process.env.ONE_BRAIN_HOME = join(root, ".one-brain");
  requests = 0;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.ONE_BRAIN_HOME;
  else process.env.ONE_BRAIN_HOME = previousHome;
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(root, { recursive: true, force: true });
});

const asset = pg0AssetName(process.platform, process.arch, detectLibc());

describe("pg0AssetName", () => {
  it("maps each supported platform to its file, and refuses others", () => {
    expect(pg0AssetName("darwin", "arm64", "gnu")).toBe("pg0-darwin-aarch64");
    expect(pg0AssetName("darwin", "x64", "gnu")).toBe("pg0-darwin-x86_64");
    expect(pg0AssetName("linux", "x64", "gnu")).toBe("pg0-linux-x86_64-gnu");
    expect(pg0AssetName("linux", "x64", "musl")).toBe("pg0-linux-x86_64-musl");
    expect(pg0AssetName("linux", "arm64", "gnu")).toBe("pg0-linux-aarch64-gnu");
    expect(pg0AssetName("linux", "arm64", "musl")).toBe("pg0-linux-aarch64-musl");
    expect(() => pg0AssetName("win32", "x64", "gnu")).toThrow();
    expect(() => pg0AssetName("linux", "ia32", "gnu")).toThrow();
  });
});

describe("ensurePg0", () => {
  it("installs a download whose checksum matches", async () => {
    await serve((_req, res) => res.end(fake));
    const bin = await ensurePg0(baseUrl, { [asset]: fakeSha });
    expect(bin).toBe(paths.pg0Bin());
    expect(statSync(bin).mode & 0o777).toBe(0o755);
    expect(existsSync(`${bin}.download`)).toBe(false);
  });

  it("follows a redirect", async () => {
    await serve((req, res) => {
      if (req.url?.startsWith("/final")) return void res.end(fake);
      res.writeHead(302, { location: "/final" }).end();
    });
    await ensurePg0(baseUrl, { [asset]: fakeSha });
    expect(existsSync(paths.pg0Bin())).toBe(true);
  });

  it("refuses a download with the wrong checksum and installs nothing", async () => {
    await serve((_req, res) => res.end(fake));
    await expect(ensurePg0(baseUrl, { [asset]: "0".repeat(64) })).rejects.toThrow("did not match its checksum");
    expect(existsSync(paths.pg0Bin())).toBe(false);
    expect(existsSync(`${paths.pg0Bin()}.download`)).toBe(false);
  });

  it("installs nothing when the connection drops halfway", async () => {
    await serve((_req, res) => {
      res.writeHead(200, { "content-length": String(fake.length) });
      res.write(fake.subarray(0, 1024));
      setTimeout(() => res.destroy(), 50);
    });
    await expect(ensurePg0(baseUrl, { [asset]: fakeSha })).rejects.toThrow("Could not download");
    expect(existsSync(paths.pg0Bin())).toBe(false);
    expect(existsSync(`${paths.pg0Bin()}.download`)).toBe(false);
  });

  it("starts again when an earlier download was interrupted", async () => {
    ensureHome();
    mkdirSync(join(paths.pg0Bin(), ".."), { recursive: true });
    writeFileSync(`${paths.pg0Bin()}.download`, "half");
    await serve((_req, res) => res.end(fake));
    await ensurePg0(baseUrl, { [asset]: fakeSha });
    expect(statSync(paths.pg0Bin()).size).toBe(fake.length);
    expect(existsSync(`${paths.pg0Bin()}.download`)).toBe(false);
  });

  it("does not download again when the program is already there", async () => {
    await serve((_req, res) => res.end(fake));
    await ensurePg0(baseUrl, { [asset]: fakeSha });
    requests = 0;
    await ensurePg0(baseUrl, { [asset]: fakeSha });
    expect(requests).toBe(0);
  });
});

describe("ensurePg0 stalls", () => {
  it("gives up when the download stalls", async () => {
    await serve((_req, res) => {
      res.writeHead(200, { "content-length": String(fake.length) });
      res.write(fake.subarray(0, 1024));
    });
    await expect(ensurePg0(baseUrl, { [asset]: fakeSha }, 300)).rejects.toThrow("Could not download");
    expect(existsSync(paths.pg0Bin())).toBe(false);
    expect(existsSync(`${paths.pg0Bin()}.download`)).toBe(false);
  });

  it("gives up when no response arrives", async () => {
    await serve(() => undefined);
    await expect(ensurePg0(baseUrl, { [asset]: fakeSha }, 300)).rejects.toThrow("Could not download");
    expect(existsSync(`${paths.pg0Bin()}.download`)).toBe(false);
  });
});

describe("the database program", () => {
  const password = "s3cret-pw-value";
  let dir: string;

  function stand(info: object | string): void {
    dir = join(root, "stand");
    mkdirSync(dir, { recursive: true });
    ensureHome();
    mkdirSync(join(paths.pg0Bin(), ".."), { recursive: true });
    writeFileSync(join(dir, "info.json"), typeof info === "string" ? info : JSON.stringify(info));
    writeFileSync(
      paths.pg0Bin(),
      `#!/bin/sh\necho "$@" >> "${dir}/calls"\nenv > "${dir}/env-$1"\nif [ "$1" = info ]; then cat "${dir}/info.json"; exit 0; fi\nif [ -f "${dir}/fail" ]; then echo "start went wrong" >&2; exit 1; fi\n`,
    );
    chmodSync(paths.pg0Bin(), 0o755);
  }

  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "");

  it("passes the password in the environment and not as an argument", async () => {
    stand({ name: "local", running: false });
    await startPg0(5555, password);
    expect(calls()).toContain("start");
    expect(calls()).not.toContain(password);
    expect(readFileSync(join(dir, "env-start"), "utf8")).toContain(`PG0_PASSWORD=${password}`);
  });

  it("does nothing when the database already runs on that port", async () => {
    stand({ name: "local", running: true, port: 5555 });
    await startPg0(5555, password);
    expect(calls()).not.toContain("start");
  });

  it("refuses when the database runs on another port", async () => {
    stand({ name: "local", running: true, port: 6000 });
    await expect(startPg0(5555, password)).rejects.toThrow("The database is already running on port 6000, not 5555.");
    expect(calls()).not.toContain("start");
  });

  it("starts when it is not running", async () => {
    stand({ name: "local", running: false });
    await startPg0(5555, password);
    expect(calls()).toContain("start");
  });

  it("throws what the start reports", async () => {
    stand({ name: "local", running: false });
    writeFileSync(join(dir, "fail"), "");
    await expect(startPg0(5555, password)).rejects.toThrow("start went wrong");
  });

  it("stop does nothing when the database is not running", async () => {
    stand({ name: "local", running: false });
    await stopPg0();
    expect(calls()).not.toContain("stop");
  });

  it("stops a running database", async () => {
    stand({ name: "local", running: true, port: 5555 });
    await stopPg0();
    expect(calls()).toContain("stop");
  });

  it("reports not running when the program is missing", async () => {
    expect(await pg0Running()).toBe(false);
  });

  it("treats output that is not the expected answer as an error", async () => {
    stand("not json");
    await expect(pg0Running()).rejects.toThrow();
    stand({ name: "local" });
    await expect(pg0Running()).rejects.toThrow();
  });
});

describe("findFreePort", () => {
  it("finds a free port", async () => {
    const port = await findFreePort();
    const probe = createTcpServer();
    await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(port, "127.0.0.1", resolve));
    await new Promise((resolve) => probe.close(resolve));
  });
});

describe("installRuntime", () => {
  function fakePackage(): string {
    const source = join(root, "fake");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "fake", version: "1.0.0", private: true }));
    writeFileSync(
      join(source, "package-lock.json"),
      JSON.stringify({ name: "fake", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fake", version: "1.0.0" } } }),
    );
    return source;
  }

  function plantSentinel(target: string): void {
    mkdirSync(join(target, "node_modules"), { recursive: true });
    writeFileSync(join(target, "node_modules", "sentinel"), "x");
  }

  it("installs, then skips when already installed for this version", async () => {
    const target = join(root, "target");
    let finished = 0;
    const finish = async () => void (finished += 1);
    await installRuntime(fakePackage(), target, "1", finish);
    plantSentinel(target);
    await installRuntime(fakePackage(), target, "1", finish);
    expect(existsSync(join(target, "node_modules", "sentinel"))).toBe(true);
    expect(finished).toBe(1);
  });

  it("installs again for a new package version", async () => {
    const target = join(root, "target");
    await installRuntime(fakePackage(), target, "1");
    plantSentinel(target);
    await installRuntime(fakePackage(), target, "2");
    expect(existsSync(join(target, "node_modules", "sentinel"))).toBe(false);
  });

  it("leaves no marker when the install fails", async () => {
    const source = fakePackage();
    writeFileSync(join(source, "package-lock.json"), "not json");
    const target = join(root, "target");
    await expect(installRuntime(source, target, "1")).rejects.toThrow();
    expect(existsSync(join(target, ".installed"))).toBe(false);
  });
});
