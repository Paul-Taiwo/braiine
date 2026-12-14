import { createHash } from "node:crypto";
import { prisma } from "@one-brain/db";
import {
  ConnectorAuthError,
  TOKEN_REQUEST_TIMEOUT_MS,
  decrypt,
  encrypt,
  getAdapter,
  type ConnectorAdapter,
  type ConnectorCredentials
} from "@one-brain/connectors";

const REFRESH_MARGIN_MS = 5 * 60_000;
const REFRESH_TRANSACTION_TIMEOUT_MS = TOKEN_REQUEST_TIMEOUT_MS + 10_000;

function needsRefresh(adapter: ConnectorAdapter, creds: ConnectorCredentials): boolean {
  return Boolean(adapter.refreshCredentials) && creds.expiresAt !== undefined
    && creds.expiresAt - Date.now() < REFRESH_MARGIN_MS;
}

function credentialsLockKey(connectionId: string): bigint {
  return BigInt(`0x${createHash("sha256").update(`connection-credentials:${connectionId}`).digest("hex").slice(0, 15)}`);
}

export async function loadConnectionCredentials(connectionId: string): Promise<ConnectorCredentials> {
  const connection = await prisma.connection.findUniqueOrThrow({ where: { id: connectionId } });
  const adapter = getAdapter(connection.kind);
  const stored = JSON.parse(decrypt(connection.credentialsEncrypted)) as ConnectorCredentials;
  if (!needsRefresh(adapter, stored)) return stored;

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${credentialsLockKey(connectionId)})`;
      const current = await tx.connection.findUniqueOrThrow({ where: { id: connectionId } });
      const latest = JSON.parse(decrypt(current.credentialsEncrypted)) as ConnectorCredentials;
      if (!needsRefresh(adapter, latest)) return latest;
      const refreshed = await adapter.refreshCredentials!(latest);
      await tx.connection.update({
        where: { id: connectionId },
        data: { credentialsEncrypted: encrypt(JSON.stringify(refreshed)) }
      });
      return refreshed;
    }, { timeout: REFRESH_TRANSACTION_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof ConnectorAuthError) {
      await prisma.connection.update({ where: { id: connectionId }, data: { status: "auth_error" } });
    }
    throw err;
  }
}
