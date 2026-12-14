import { randomUUID } from "node:crypto";
import { ContinuityModel, type Op } from "./model.js";
import { execute } from "./drivers/index.js";
import { createFixture, resolveIds, settleProjections } from "./drivers/fixture.js";
import { harnessNow, onHarnessClock, resetHarnessClock, tickHarnessClock } from "./drivers/harness-clock.js";
import { checkStep, needsFor, type InvariantName } from "./invariants.js";
import { observe } from "./observe.js";

export type Failure = { invariant: InvariantName; step: number; op: Op; detail: string; ops: Op[] };

export async function runSequence(ops: readonly Op[], invariants: readonly InvariantName[],
  abortOn: readonly InvariantName[] = []): Promise<Failure | null> {
  resetHarnessClock();
  return onHarnessClock(() => runOnHarnessClock(ops, invariants, abortOn));
}

async function runOnHarnessClock(ops: readonly Op[], invariants: readonly InvariantName[],
  abortOn: readonly InvariantName[]): Promise<Failure | null> {
  const fixture = await createFixture(`cm${randomUUID().replaceAll("-", "").slice(0, 12)}`);
  const model = new ContinuityModel(() => harnessNow().getTime(), fixture.bootstrap);
  const checked = [...abortOn, ...invariants.filter((name) => !abortOn.includes(name))];
  const needs = needsFor(checked);
  await resolveIds(fixture, model, [...model.records.keys()]);
  let before = await observe(fixture, needs);
  for (const [step, op] of ops.entries()) {
    tickHarnessClock();
    const driver = await execute(fixture, model, op);
    await settleProjections(fixture);
    const result = model.apply(op);
    await resolveIds(fixture, model, result.touched);
    const after = await observe(fixture, needs);
    const divergence = await checkStep({ fixture, model, op, result, driver, before, after }, checked);
    if (divergence && abortOn.includes(divergence.invariant) && !invariants.includes(divergence.invariant)) return null;
    if (divergence) return { ...divergence, step, op, ops: [...ops] };
    before = after;
  }
  return null;
}

export async function shrink(failure: Failure, abortOn: readonly InvariantName[] = []): Promise<Failure> {
  let best = { ...failure, ops: failure.ops.slice(0, failure.step + 1) };
  let size = Math.max(1, Math.floor(best.ops.length / 2));
  while (size >= 1) {
    let reduced = false;
    for (let start = 0; start + size <= best.ops.length && best.ops.length > 1; start += size) {
      const candidate = [...best.ops.slice(0, start), ...best.ops.slice(start + size)];
      const replay = await runSequence(candidate, [failure.invariant], abortOn);
      if (replay && JSON.stringify(replay.op) === JSON.stringify(failure.op)) {
        best = { ...replay, ops: candidate.slice(0, replay.step + 1) };
        reduced = true;
        start -= size;
      }
    }
    if (!reduced) size = Math.floor(size / 2);
  }
  return best;
}

export function formatFailure(failure: Failure, seed: number | string): string {
  return [
    `invariant ${failure.invariant} diverged (seed ${seed}, step ${failure.step})`,
    `operation: ${JSON.stringify(failure.op)}`,
    failure.detail,
    `sequence (${failure.ops.length} ops):`,
    ...failure.ops.map((op, index) => `  ${index}: ${JSON.stringify(op)}`)
  ].join("\n");
}
