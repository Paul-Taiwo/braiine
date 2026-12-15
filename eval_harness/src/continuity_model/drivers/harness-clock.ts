import { withContinuityClock } from "@one-brain/continuity-writes";

const STEP_TICK_MS = 10;

let virtualMs = Date.now();

export function harnessNow(): Date {
  return new Date(virtualMs);
}

export function advanceHarnessClock(ms: number): void {
  virtualMs += ms;
}

export function tickHarnessClock(): void {
  virtualMs += STEP_TICK_MS;
}

export function resetHarnessClock(): void {
  virtualMs = Date.now();
}

export function onHarnessClock<T>(run: () => Promise<T>): Promise<T> {
  return withContinuityClock(harnessNow, run);
}
