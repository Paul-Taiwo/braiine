import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import type { Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";
import { resetCaptureStateForTests } from "./capture.js";

const SETTLE_TIMEOUT_MS = 15_000;
const SETTLE_POLL_MS = 50;
const FOREIGN_KEY_VIOLATION = "23503";

const EMPTY_EXTRACTION = JSON.stringify({
  facts: [], decisions: [], tasks: [], conventions: [], entities: [], edges: []
});

export type FakeOpenAI = {
  baseUrl: string;
  requestBodies: string[];
  respondWith: (extraction: Record<string, unknown>) => void;
  holdNext: () => () => void;
  close: () => Promise<void>;
};

export async function startFakeOpenAI(): Promise<FakeOpenAI> {
  const requestBodies: string[] = [];
  let extraction = EMPTY_EXTRACTION;
  let gate: Promise<void> | undefined;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      requestBodies.push(body);
      const held = gate;
      gate = undefined;
      await held;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        created: 0,
        model: "test",
        choices: [{ index: 0, finish_reason: "stop",
          message: { role: "assistant", content: extraction } }]
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requestBodies,
    respondWith: (next) => {
      extraction = JSON.stringify({ ...JSON.parse(EMPTY_EXTRACTION), ...next });
    },
    holdNext: () => {
      let release = () => {};
      gate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

export async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
}

async function waitUntilNoneRunning(countRunning: () => Promise<number>, what: string): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    if (await countRunning() === 0) return;
    if (Date.now() > deadline) throw new Error(`${what} are still being worked on`);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

async function settleProjections(tenantId: string): Promise<void> {
  await prisma.$executeRaw`DELETE FROM projection_jobs WHERE tenant_id = ${tenantId} AND status IN ('pending', 'failed')`;
  await waitUntilNoneRunning(
    () => prisma.projectionJob.count({ where: { tenantId, status: "processing" } }),
    `projection jobs for ${tenantId}`
  );
}

async function settleOutbox(tenantId: string): Promise<void> {
  await prisma.$executeRaw`DELETE FROM continuity_outbox WHERE tenant_id = ${tenantId} AND status = 'pending'`;
  await waitUntilNoneRunning(
    () => prisma.continuityOutbox.count({ where: { tenantId, status: "dispatching" } }),
    `outbox jobs for ${tenantId}`
  );
}

function isForeignKeyViolation(error: unknown): boolean {
  if (!(error instanceof Error) || !("meta" in error)) return false;
  const { meta } = error;
  return typeof meta === "object" && meta !== null && "code" in meta && meta.code === FOREIGN_KEY_VIOLATION;
}

export async function deleteTenantRows(tenantId: string): Promise<void> {
  await settleProjections(tenantId);
  await settleOutbox(tenantId);
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`
    select table_name from information_schema.columns
    where table_schema = 'public' and column_name = 'tenant_id'`;
  let pending = tables.map((t) => t.table_name);
  while (pending.length > 0) {
    const blocked: string[] = [];
    for (const table of pending) {
      try {
        await prisma.$executeRawUnsafe(`delete from "${table}" where tenant_id = $1`, tenantId);
      } catch (error) {
        if (!isForeignKeyViolation(error)) throw error;
        blocked.push(table);
      }
    }
    if (blocked.length === pending.length) throw new Error(`cannot delete rows from ${blocked.join(", ")}`);
    pending = blocked;
  }
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
}

export function resetCaptureState(): void {
  resetCaptureStateForTests();
}

export type ExtractionFixture = {
  fake: FakeOpenAI;
  tenantId: string;
  actorId: string;
  claims: Claims;
  addPerson: () => Promise<Claims>;
  cleanup: () => Promise<void>;
};

export async function startExtractionFixture(): Promise<ExtractionFixture> {
  const fake = await startFakeOpenAI();
  const suffix = randomUUID().replaceAll("-", "");
  const tenantId = `capture-flush-${suffix}`;
  const actorId = `owner-${suffix}`;
  await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
  await prisma.user.create({ data: { id: actorId, email: `${actorId}@test.local` } });
  await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId, role: "owner" } });
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: actorId, tenant_id: tenantId, roles: ["owner"],
    scopes: ["brain.capture"], iat: now, exp: now + 3600, jti: suffix };
  const extraUserIds: string[] = [];
  const addPerson = async (): Promise<Claims> => {
    const id = `member-${randomUUID().replaceAll("-", "")}`;
    extraUserIds.push(id);
    await prisma.user.create({ data: { id, email: `${id}@test.local` } });
    await prisma.userTenantMembership.create({ data: { tenantId, userId: id, role: "owner" } });
    return { ...claims, sub: id, jti: id };
  };
  return {
    fake, tenantId, actorId, claims, addPerson,
    cleanup: async () => {
      resetCaptureState();
      await fake.close();
      await deleteTenantRows(tenantId);
      await prisma.user.deleteMany({ where: { id: { in: [actorId, ...extraUserIds] } } });
    }
  };
}
