import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CHANNELS, generate, SCENARIOS, type Channel } from "./generator.js";
import { INVARIANTS } from "./invariants.js";
import { formatFailure, runSequence, shrink, type Failure } from "./runner.js";
import { closeIngestServer, createFixture } from "./drivers/fixture.js";
import type { BootstrapConvention } from "./model.js";

const mockObjects = vi.hoisted(() => new Map<string, string>());

vi.mock("@one-brain/storage", () => ({
  putObject: async (key: string, body: Buffer | string) => {
    mockObjects.set(key, body.toString());
  },
  getObject: async (key: string) => ({ body: mockObjects.get(key) ?? "", contentType: "text/markdown" }),
  getObjectBuffer: async (key: string) => ({ body: Buffer.from(mockObjects.get(key) ?? ""), contentType: "text/markdown" }),
  deleteObject: async (key: string) => {
    mockObjects.delete(key);
  },
  getSignedUrl: async (key: string) => `memory://${key}`
}));

vi.mock("@one-brain/ingest-service/ingest", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  extractFromText: async (text: string) => JSON.parse(text)
}));

const ENABLED = process.env.CONTINUITY_MODEL === "1";
const CI_SEEDS = [11, 23, 37];
const CI_OPS = 20;
const LONG_SEED = process.env.CONTINUITY_MODEL_SEED ? Number(process.env.CONTINUITY_MODEL_SEED) : null;
const LONG_OPS = Number(process.env.CONTINUITY_MODEL_OPS ?? "0");
const SHRINK_LONG_RUN = process.env.CONTINUITY_MODEL_SHRINK === "1";
const BASELINE_SEEDS = Number(process.env.CONTINUITY_MODEL_BASELINE_SEEDS ?? "0");
const BASELINE_SETS = process.env.CONTINUITY_MODEL_BASELINE_SETS?.split(",") ?? null;
const STEP_BUDGET_MS = 4_000;
const CI_CHANNELS: readonly Channel[] = CHANNELS;

let bootstrap: BootstrapConvention[] = [];

function report(failure: Failure | null, seed: number | string): string | null {
  return failure ? formatFailure(failure, seed) : null;
}

describe.skipIf(!ENABLED)("continuity reference model against the real system", () => {
  beforeAll(async () => {
    const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
    execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
    bootstrap = (await createFixture(`cmboot${Date.now()}`)).bootstrap;
  }, 120_000);

  afterAll(async () => {
    await closeIngestServer();
  });

  for (const [name, ops] of Object.entries(SCENARIOS)) {
    it(`agrees on the "${name}" scenario`, async () => {
      expect(report(await runSequence(ops, INVARIANTS), name)).toBeNull();
    }, ops.length * STEP_BUDGET_MS + 30_000);
  }

  for (const seed of CI_SEEDS) {
    it(`agrees on seed ${seed}`, async () => {
      expect(report(await runSequence(generate(seed, CI_OPS, bootstrap, CI_CHANNELS), INVARIANTS), seed)).toBeNull();
    }, CI_OPS * STEP_BUDGET_MS + 30_000);
  }

  it.runIf(LONG_SEED !== null && LONG_OPS > 0)("agrees on the configured long run", async () => {
    const seed = LONG_SEED ?? 0;
    const failure = await runSequence(generate(seed, LONG_OPS, bootstrap, CI_CHANNELS), INVARIANTS);
    expect(report(failure && SHRINK_LONG_RUN ? await shrink(failure) : failure, seed)).toBeNull();
  }, SHRINK_LONG_RUN ? 6 * 60 * 60_000 : LONG_OPS * STEP_BUDGET_MS + 60_000);

  it.runIf(BASELINE_SEEDS > 0)("records the first shrunk divergence per invariant and channel", async () => {
    const channelSets: Array<[string, readonly Channel[]]> = [["all", CI_CHANNELS], ...CHANNELS.map((channel): [string, readonly Channel[]] => [channel, [channel]])];
    for (const [label, channels] of channelSets) {
      if (BASELINE_SETS && !BASELINE_SETS.includes(label)) continue;
      for (const invariant of INVARIANTS) {
        let found: string | null = null;
        for (let seed = 1; seed <= BASELINE_SEEDS && !found; seed += 1) {
          const abortOn = invariant === "outcome" ? [] : ["outcome" as const];
          const failure = await runSequence(generate(seed, CI_OPS, bootstrap, channels), [invariant], abortOn);
          if (failure) found = formatFailure(await shrink(failure, abortOn), seed);
        }
        console.log(`\n=== ${label} / ${invariant} ===\n${found ?? `no divergence in ${BASELINE_SEEDS} seeds`}`);
      }
    }
    for (const [name, ops] of Object.entries(SCENARIOS)) {
      if (BASELINE_SETS && !BASELINE_SETS.includes("scenarios")) continue;
      for (const invariant of INVARIANTS) {
        const failure = await runSequence(ops, [invariant]);
        console.log(`\n=== scenario ${name} / ${invariant} ===\n${failure ? formatFailure(failure, name) : "agrees"}`);
      }
    }
  }, 6 * 60 * 60_000);
});
