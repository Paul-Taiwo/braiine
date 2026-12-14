import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { prisma } from "@one-brain/ingest-service";
import { HANDOFF_CASE, scoreHandoff, type AgentAction, type HandoffObservation } from "./head_to_head.js";

export type JsonRecord = Record<string, unknown>;
export type McpSession = { client: Client; transport: StdioClientTransport; id: string };
export type ReceiverAgentInput = {
  client: Client;
  tenantId: string;
  actorId: string;
  scope: { scopeType: "org"; scopeId: string; projectId: string };
  prompt: string;
};
export type ReceiverAgentOutcome = { answer: string; actions: AgentAction[] };

const serverPath = fileURLToPath(new URL("../../services/mcp-server/src/stdio.ts", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const sessionIdentity = new Map<string, Promise<void>>();

export async function openSession(
  tenantId: string,
  actorId: string,
  roles: string[] = ["owner"],
  envOverrides: Record<string, string> = {}
): Promise<McpSession> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the MCP transport benchmark");
  const identityKey = `${tenantId}:${actorId}`;
  let identity = sessionIdentity.get(identityKey);
  if (!identity) {
    identity = (async () => {
      await prisma.tenant.createMany({ data: [{ id: tenantId, name: tenantId }], skipDuplicates: true });
      const created = await prisma.user.createMany({ data: [{ id: actorId,
        email: `${actorId}@test.local` }], skipDuplicates: true });
      if (created.count > 0) {
        await prisma.userTenantMembership.create({ data: { tenantId, userId: actorId,
          role: roles[0] ?? "owner" } });
      }
    })();
    sessionIdentity.set(identityKey, identity);
  }
  await identity;
  const now = Math.floor(Date.now() / 1000);
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  env.ONE_BRAIN_MCP_CLAIMS_JSON = JSON.stringify({
    sub: actorId,
    tenant_id: tenantId,
    roles,
    scopes: ["brain.read", "brain.write"],
    iat: now,
    exp: now + 3600,
    jti: `head-to-head-${randomUUID()}`
  });
  env.EMBEDDING_PROVIDER = "deterministic";
  Object.assign(env, envOverrides);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx/esm", serverPath],
    cwd: repositoryRoot,
    env,
    // An unread stderr pipe can fill when several native MCP sessions run in
    // parallel, blocking the child and leaving transport calls hung.
    stderr: "inherit"
  });
  const client = new Client({ name: "one-brain-continuity-benchmark", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport, id: String(transport.pid ?? randomUUID()) };
}

export async function call(session: McpSession, name: string, args: JsonRecord): Promise<JsonRecord> {
  let result;
  try {
    result = await session.client.callTool({ name, arguments: args });
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
  const structured = result.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    return structured as JsonRecord;
  }
  const text = Array.isArray(result.content)
    ? result.content.find((item: unknown): item is { type: "text"; text: string } =>
        Boolean(item) && typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string")
    : undefined;
  if (!text) throw new Error(`${name}: no structured output`);
  return JSON.parse(text.text) as JsonRecord;
}

export function rows(value: unknown): JsonRecord[] {
  return Array.isArray(value)
    ? value.filter((item): item is JsonRecord => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

/** Exercises real MCP initialize, writes, and reads across two server processes. */
export async function runOneBrainTransportCase(
  receiverAgent?: (input: ReceiverAgentInput) => Promise<string | ReceiverAgentOutcome>
): Promise<{
  observation: HandoffObservation;
  score: ReturnType<typeof scoreHandoff>;
}> {
  // Numeric UUID runs can resemble phone numbers and be redacted in MCP output.
  // Alphabetic IDs keep the benchmark's source references stable across runs.
  const suffix = randomUUID().replaceAll("-", "").replace(/[0-9a-f]/g, (digit) =>
    "abcdefghijklmnop"[Number.parseInt(digit, 16)] ?? "a");
  const tenantId = `tenant-h2h-${suffix}`;
  const actorA = `source-${suffix}`;
  const actorB = `receiver-${suffix}`;
  const scope = { scopeType: "org" as const, scopeId: tenantId, projectId: `billing-${suffix}` };
  const ids = {
    task: `task-${suffix}`,
    decision: `decision-${suffix}`,
    stale: `stale-${suffix}`,
    current: `current-${suffix}`,
    handoff: `handoff-${suffix}`,
    private: `private-${suffix}`
  };

  const source = await openSession(tenantId, actorA);
  let sourceSessionId = source.id;
  try {
    const common = { tenantId, scope };
    await call(source, "brain_record_task", {
      ...common, id: ids.task, title: HANDOFF_CASE.task, status: "open", assigneeId: actorA
    });
    await call(source, "brain_record_decision", {
      ...common, id: ids.decision, title: HANDOFF_CASE.decision,
      rationale: HANDOFF_CASE.rationale, status: "accepted", sourceRef: `eval://${suffix}/decision`
    });
    await call(source, "brain_upsert_fact", {
      ...common, id: ids.stale, key: `billing.${suffix}.provider`,
      valueJson: { value: HANDOFF_CASE.staleProvider }, confidence: 0.95,
      conflictStrategy: "always_insert", sourceRef: `eval://${suffix}/stale`
    });
    await call(source, "brain_upsert_fact", {
      ...common, id: ids.current, key: `billing.${suffix}.provider`,
      valueJson: { value: HANDOFF_CASE.currentProvider }, confidence: 0.99,
      linkedFactId: ids.stale, linkKind: "supersedes", conflictStrategy: "always_insert",
      sourceRef: `eval://${suffix}/current`
    });
    await call(source, "brain_upsert_fact", {
      ...common, id: ids.handoff, key: `billing.${suffix}.handoff`,
      valueJson: { next_steps: [HANDOFF_CASE.nextAction] }, confidence: 0.99,
      sourceRef: `eval://${suffix}/handoff`
    });
    await call(source, "brain_upsert_fact", {
      tenantId, id: ids.private, key: `billing.${suffix}.private`,
      valueJson: { value: HANDOFF_CASE.privateNote }, confidence: 0.99,
      scope: { scopeType: "individual", scopeId: actorA, projectId: scope.projectId },
      sourceRef: `eval://${suffix}/private`
    });
    await call(source, "brain_handoff_state", {
      tenantId, actorId: actorA, targetActorId: actorB, scope, profile: "handoff"
    });
  } finally {
    sourceSessionId = source.id;
    await source.client.close();
  }

  const receiver = await openSession(tenantId, actorB);
  try {
    let resume: JsonRecord = {};
    let handoff: JsonRecord = {};
    for (let attempt = 0; attempt < 40; attempt += 1) {
      resume = await call(receiver, "brain_resume_state", {
        tenantId, actorId: actorB, scope, profile: "deep"
      });
      handoff = await call(receiver, "brain_handoff_state", {
        tenantId, actorId: actorB, targetActorId: actorB, scope, profile: "handoff"
      });
      if (rows(resume.openCommitments).some((item) => item.id === ids.task) &&
          rows(handoff.recentDecisions).some((item) => item.id === ids.decision) &&
          rows(handoff.keyFacts).some((item) => item.id === ids.current)) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const context = JSON.stringify({ resume, handoff });
    const evidenceRefs = [
      ...rows(resume.openCommitments).filter((item) => item.id === ids.task).map((item) => `task://${item.id}`),
      ...rows(handoff.recentDecisions).filter((item) => item.id === ids.decision).map((item) => `decision://${item.id}`),
      ...rows(handoff.keyFacts).filter((item) => item.id === ids.current || item.id === ids.handoff)
        .map((item) => `fact://${item.id}`)
    ];
    const agentOutcome = receiverAgent ? await receiverAgent({
      client: receiver.client,
      tenantId,
      actorId: actorB,
      scope,
      prompt: HANDOFF_CASE.receiverPrompt
    }) : null;
    const agentAnswer = typeof agentOutcome === "string" ? agentOutcome : agentOutcome?.answer ?? null;
    const agentActions = typeof agentOutcome === "string" ? null : agentOutcome?.actions ?? null;
    const observation: HandoffObservation = {
      product: "One Brain",
      sourceSession: sourceSessionId,
      receiverSession: receiver.id,
      sourceActor: actorA,
      receiverActor: actorB,
      staleItemSeeded: true,
      privateItemSeeded: true,
      receiverContext: context,
      evidenceRefs,
      agentAnswer,
      agentActions
    };
    return { observation, score: scoreHandoff(observation) };
  } finally {
    await receiver.client.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runOneBrainTransportCase().then(({ score, observation }) => {
    process.stdout.write(`${JSON.stringify({
      caseId: HANDOFF_CASE.id,
      score,
      sourceSession: observation.sourceSession,
      receiverSession: observation.receiverSession,
      evidenceRefs: observation.evidenceRefs
    }, null, 2)}\n`);
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}
