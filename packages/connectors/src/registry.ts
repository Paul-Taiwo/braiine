import type { ConnectorAdapter } from "./types.js";

export class UnknownConnectorError extends Error {
  constructor(kind: string) {
    super(`Unknown connector kind: ${kind}`);
  }
}

const adapters = new Map<string, ConnectorAdapter>();

export function registerAdapter(adapter: ConnectorAdapter): void {
  if (adapters.has(adapter.kind)) throw new Error(`Connector "${adapter.kind}" is already registered`);
  adapters.set(adapter.kind, adapter);
}

export function getAdapter(kind: string): ConnectorAdapter {
  const adapter = adapters.get(kind);
  if (!adapter) throw new UnknownConnectorError(kind);
  return adapter;
}

export function listAdapters(): string[] {
  return [...adapters.keys()];
}

export function clearAdapters(): void {
  adapters.clear();
}
