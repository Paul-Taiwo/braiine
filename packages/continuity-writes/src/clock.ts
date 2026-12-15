import { AsyncLocalStorage } from "node:async_hooks";

export type ContinuityClock = () => Date;

const clocks = new AsyncLocalStorage<ContinuityClock>();

export function continuityNow(): Date {
  const value = (clocks.getStore() ?? (() => new Date()))();
  return new Date(value.getTime());
}

export function withContinuityClock<T>(clock: ContinuityClock, run: () => T): T {
  return clocks.run(clock, run);
}
