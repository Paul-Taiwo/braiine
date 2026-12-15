import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { eventResourceVisibilityWhere } from "@one-brain/db";
import { appendEventLog } from "@one-brain/ingest-service";
import { backfillEventAudience, projectGenericCommand } from "@one-brain/continuity-writes";
import { projectWorkingState } from "../../ingest-service/src/projections.js";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

describe("resource ACLs on event-derived continuity", () => {
  it("backfills legacy document audiences in batches without exposing private or deleted resources", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `legacy-audience-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const readerId = `reader-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: readerId, email: `${readerId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: readerId, tenantId, role: "member" }
    ] });
    const resources = [
      { kind: "artifact", audience: "org" },
      { kind: "artifact", audience: "private" },
      { kind: "folder", audience: "org" },
      { kind: "folder", audience: "private" }
    ] as const;
    const ids = new Map<string, string>();
    for (const resource of resources) {
      const resourceId = `${resource.kind}-${resource.audience}-${suffix}`;
      if (resource.kind === "artifact") {
        await prisma.artifact.create({ data: { id: resourceId, tenantId, name: resourceId,
          artifactType: "doc", mimeType: "text/plain", storageKey: resourceId,
          visibility: resource.audience, scopeType: "org", scopeId: tenantId, storedBy: ownerId } });
      } else {
        await prisma.knowledgeFolder.create({ data: { id: resourceId, tenantId, name: resourceId,
          scopeType: resource.audience === "org" ? "org" : "individual",
          scopeId: resource.audience === "org" ? tenantId : ownerId, createdBy: ownerId } });
      }
      const eventId = `legacy-${resourceId}`;
      ids.set(`${resource.kind}-${resource.audience}`, eventId);
      await prisma.eventLog.create({ data: { id: eventId, tenantId,
        scopeType: resource.kind === "folder" && resource.audience === "private" ? "individual" : "org",
        scopeId: resource.kind === "folder" && resource.audience === "private" ? ownerId : tenantId,
        actorId: ownerId, eventType: `${resource.kind}.created`,
        resourceType: resource.kind, resourceId,
        sourceRef: `${resource.kind}://${resourceId}`,
        payloadJson: { summary: `audiencebackfill ${resourceId}` },
        provenanceJson: { source: "legacy" }, idempotencyKey: eventId } });
    }
    const deletedId = `legacy-deleted-${suffix}`;
    await prisma.eventLog.create({ data: { id: deletedId, tenantId,
      scopeType: "org", scopeId: tenantId, actorId: ownerId,
      eventType: "artifact.deleted", resourceType: "artifact", resourceId: `missing-${suffix}`,
      sourceRef: `artifact://missing-${suffix}`,
      payloadJson: { summary: `audiencebackfill missing-${suffix}` },
      provenanceJson: { source: "legacy" }, idempotencyKey: deletedId } });
    const visible = async (userId: string) => {
      const rows = await prisma.eventLog.findMany({ where: { tenantId,
        AND: [await eventResourceVisibilityWhere(tenantId, userId)] }, select: { id: true } });
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: userId, tenant_id: tenantId,
        roles: [userId === ownerId ? "owner" : "member"], scopes: ["brain.read"],
        iat: now, exp: now + 3600, jti: `${userId}-${suffix}` };
      const timeline = (await dispatchToolCall({ tool: "brain_get_timeline", input: {
        tenantId, target: "audiencebackfill", limit: 20
      } }, undefined, { claims })).output;
      return { whereIds: rows.map((row) => row.id), timeline: JSON.stringify(timeline) };
    };
    const before = await visible(ownerId);
    expect(before.whereIds).toEqual([]);
    expect(before.timeline).not.toContain(ids.get("artifact-org")!);
    expect(await backfillEventAudience({ tenantId, batchSize: 1 }))
      .toEqual({ scanned: 5, updated: 4 });
    const owner = await visible(ownerId);
    const reader = await visible(readerId);
    for (const id of ids.values()) {
      expect(owner.whereIds).toContain(id);
      expect(owner.timeline).toContain(id);
    }
    for (const key of ["artifact-org", "folder-org"]) {
      expect(reader.whereIds).toContain(ids.get(key)!);
      expect(reader.timeline).toContain(ids.get(key)!);
    }
    for (const key of ["artifact-private", "folder-private"]) {
      expect(reader.whereIds).not.toContain(ids.get(key)!);
      expect(reader.timeline).not.toContain(ids.get(key)!);
    }
    expect(owner.whereIds).not.toContain(deletedId);
    expect(reader.whereIds).not.toContain(deletedId);
    expect(await prisma.eventLog.findUniqueOrThrow({ where: { id: deletedId } }))
      .toMatchObject({ provenanceJson: { source: "legacy" } });
    expect(await backfillEventAudience({ tenantId, batchSize: 2 }))
      .toEqual({ scanned: 1, updated: 0 });
  });
  it("links an artifact event created before the resource migration", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `legacy-artifact-${suffix}`;
    const eventId = `legacy-artifact-event-${suffix}`;
    const artifactId = `legacy-artifact-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    try {
      await prisma.eventLog.create({ data: { id: eventId, tenantId,
        scopeType: "org", scopeId: tenantId, eventType: "artifact.created",
        sourceRef: `artifact://${artifactId}`, payloadJson: { id: artifactId },
        idempotencyKey: eventId } });
      await prisma.eventLog.update({ where: { id: eventId },
        data: { resourceType: null, resourceId: null } });
      const migration = readFileSync(fileURLToPath(new URL(
        "../../../packages/db/prisma/migrations/20261020153136_event_resource_artifact_folder/migration.sql",
        import.meta.url)), "utf8");
      const backfill = migration.slice(migration.indexOf("UPDATE event_log SET event_type = event_type"));
      expect(backfill).toMatch(/^UPDATE event_log SET event_type = event_type/);
      await prisma.$executeRawUnsafe(backfill);
      await prisma.$executeRawUnsafe(backfill);
      expect(await prisma.eventLog.findUniqueOrThrow({ where: { id: eventId } }))
        .toMatchObject({ resourceType: "artifact", resourceId: artifactId });
    } finally {
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it("links artifact and folder commands and their diff entries to resource ACLs", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `resource-artifact-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const readerId = `reader-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: readerId, email: `${readerId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: readerId, tenantId, role: "member" }
    ] });
    const events = [];
    for (const kind of ["artifact", "folder"] as const) {
      const resourceId = `${kind}-${suffix}`;
      if (kind === "artifact") {
        await prisma.artifact.create({ data: { id: resourceId, tenantId, name: resourceId,
          artifactType: "doc", mimeType: "text/plain", storageKey: resourceId,
          visibility: "org", scopeType: "org", scopeId: tenantId, storedBy: ownerId } });
      } else {
        await prisma.knowledgeFolder.create({ data: { id: resourceId, tenantId, name: resourceId,
          scopeType: "org", scopeId: tenantId, createdBy: ownerId } });
      }
      const event = await appendEventLog({ id: `event-${kind}-${suffix}`, tenantId, actorId: ownerId,
        scope, eventType: `${kind}.created`, sourceRef: `${kind}://${resourceId}`,
        payloadJson: { id: resourceId }, idempotencyKey: `command-${kind}-${suffix}` });
      expect(await prisma.eventLog.findUniqueOrThrow({ where: { id: event.id } }))
        .toMatchObject({ resourceType: kind, resourceId });
      await projectGenericCommand({ id: event.id, tenantId, scope,
        eventType: `${kind}.created`, payload: { id: resourceId },
        principal: { kind: "user", userId: ownerId } });
      const audit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
        operationKey: `projection:${event.id}`, kind: "audit" } });
      expect(audit).toMatchObject({ resourceType: kind, resourceId });
      events.push({ kind, resourceId, eventId: audit.id });
    }
    await prisma.aclRule.create({ data: { id: `deny-${suffix}`, tenantId,
      resourceType: "artifact", resourceId: events[0]!.resourceId,
      subjectType: "principal", subjectId: readerId, effect: "deny" } });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: readerId, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"],
      iat: now, exp: now + 3600, jti: suffix };
    const diff = (await dispatchToolCall({ tool: "brain_state_diff", input: { tenantId, scope,
      fromVersion: `org:${tenantId}:v0`, toVersion: `org:${tenantId}:v2` } }, undefined, { claims })).output;
    expect(JSON.stringify(diff)).not.toContain(events[0]!.eventId);
    expect(JSON.stringify(diff)).toContain(events[1]!.eventId);
    expect(JSON.stringify(diff)).toContain("folder");
  });

  it("shows artifact and folder events only to actors who can read those resources", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `resource-visibility-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const readerId = `reader-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: readerId, email: `${readerId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: readerId, tenantId, role: "member" }
    ] });
    const resources = [
      { kind: "artifact", name: "private", visibility: "private", scopeType: "org", scopeId: tenantId },
      { kind: "artifact", name: "archived", visibility: "archived", scopeType: "org", scopeId: tenantId },
      { kind: "artifact", name: "shared", visibility: "org", scopeType: "org", scopeId: tenantId },
      { kind: "folder", name: "personal", scopeType: "individual", scopeId: ownerId },
      { kind: "folder", name: "shared", scopeType: "org", scopeId: tenantId }
    ] as const;
    const auditIds = new Map<string, string>();
    const commandIds = new Map<string, string>();
    for (const resource of resources) {
      const id = `${resource.kind}-${resource.name}-${suffix}`;
      if (resource.kind === "artifact") {
        await prisma.artifact.create({ data: { id, tenantId, name: id, artifactType: "doc",
          mimeType: "text/plain", storageKey: id, visibility: resource.visibility,
          scopeType: resource.scopeType, scopeId: resource.scopeId, storedBy: ownerId } });
      } else {
        await prisma.knowledgeFolder.create({ data: { id, tenantId, name: id,
          scopeType: resource.scopeType, scopeId: resource.scopeId, createdBy: ownerId } });
      }
      const command = await appendEventLog({ id: `command-${id}`, tenantId, actorId: ownerId,
        scope, eventType: `${resource.kind}.created`, sourceRef: `${resource.kind}://${id}`,
        payloadJson: { id, summary: `resourceprobe ${resource.kind}-${resource.name}` }, idempotencyKey: `command-${id}` });
      commandIds.set(`${resource.kind}-${resource.name}`, command.id);
      await projectGenericCommand({ id: command.id, tenantId, scope,
        eventType: `${resource.kind}.created`, payload: { id },
        principal: { kind: "user", userId: ownerId } });
      const audit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
        operationKey: `projection:${command.id}`, kind: "audit" } });
      auditIds.set(`${resource.kind}-${resource.name}`, audit.id);
    }
    const now = Math.floor(Date.now() / 1000);
    const read = async (userId: string, tool: "brain_state_diff" | "brain_get_timeline") => {
      const claims = { sub: userId, tenant_id: tenantId, roles: [userId === ownerId ? "owner" : "member"],
        scopes: ["brain.read"], iat: now, exp: now + 3600, jti: `${userId}-${suffix}` };
      const input = tool === "brain_state_diff"
        ? { tenantId, scope, fromVersion: `org:${tenantId}:v0`, toVersion: `org:${tenantId}:v5` }
        : { tenantId, target: "resourceprobe", limit: 30 };
      return JSON.stringify((await dispatchToolCall({ tool, input }, undefined, { claims })).output);
    };
    for (const tool of ["brain_state_diff", "brain_get_timeline"] as const) {
      const owner = await read(ownerId, tool);
      const reader = await read(readerId, tool);
      const ids = tool === "brain_state_diff" ? auditIds : commandIds;
      for (const key of ["artifact-private", "artifact-shared", "folder-personal", "folder-shared"]) {
        expect(owner).toContain(ids.get(key)!);
      }
      expect(owner).not.toContain(ids.get("artifact-archived")!);
      expect(reader).not.toContain(ids.get("artifact-private")!);
      expect(reader).not.toContain(ids.get("artifact-archived")!);
      expect(reader).not.toContain(ids.get("folder-personal")!);
      expect(reader).toContain(ids.get("artifact-shared")!);
      expect(reader).toContain(ids.get("folder-shared")!);
    }
  });
  it("keeps archived and deleted resource events visible to their original audience", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `historical-resource-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const readerId = `reader-${suffix}`;
    const orgScope = { scopeType: "org" as const, scopeId: tenantId };
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: readerId, email: `${readerId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: readerId, tenantId, role: "member" }
    ] });
    const resources = [
      { kind: "artifact", audience: "org" },
      { kind: "artifact", audience: "private" },
      { kind: "folder", audience: "org" },
      { kind: "folder", audience: "private" }
    ] as const;
    const events: Array<{ audience: "org" | "private"; commandId: string; auditId: string }> = [];
    for (const resource of resources) {
      const id = `${resource.kind}-${resource.audience}-${suffix}`;
      const scope = resource.kind === "folder" && resource.audience === "private"
        ? { scopeType: "individual" as const, scopeId: ownerId } : orgScope;
      if (resource.kind === "artifact") {
        await prisma.artifact.create({ data: { id, tenantId, name: id,
          artifactType: "doc", mimeType: "text/plain", storageKey: id,
          visibility: resource.audience === "org" ? "org" : "private",
          scopeType: "org", scopeId: tenantId, storedBy: ownerId } });
      } else {
        await prisma.knowledgeFolder.create({ data: { id, tenantId, name: id,
          scopeType: scope.scopeType, scopeId: scope.scopeId, createdBy: ownerId } });
      }
      const command = await appendEventLog({ id: `created-${id}`, tenantId, actorId: ownerId,
        scope, eventType: `${resource.kind}.created`, sourceRef: `${resource.kind}://${id}`,
        payloadJson: { id, summary: `historicalprobe ${id}` }, idempotencyKey: `created-${id}` });
      await projectGenericCommand({ id: command.id, tenantId, scope,
        eventType: `${resource.kind}.created`, payload: { id },
        principal: { kind: "user", userId: ownerId } });
      const audit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
        operationKey: `projection:${command.id}`, kind: "audit" } });
      events.push({ audience: resource.audience, commandId: command.id, auditId: audit.id });
      if (resource.kind === "artifact") {
        await prisma.artifact.update({ where: { tenantId_id: { tenantId, id } },
          data: { visibility: "archived", parsedMeta: {
            continuityArchiveVisibility: resource.audience === "org" ? "org" : "private"
          } } });
      } else {
        await prisma.knowledgeFolder.delete({ where: { id } });
      }
      const retired = await appendEventLog({ id: `retired-${id}`, tenantId, actorId: ownerId,
        scope, eventType: resource.kind === "artifact" ? "artifact.archived" : "folder.deleted",
        sourceRef: `${resource.kind}://${id}`,
        payloadJson: { id, summary: `historicalprobe retired ${id}` },
        idempotencyKey: `retired-${id}` });
      await projectGenericCommand({ id: retired.id, tenantId, scope,
        eventType: resource.kind === "artifact" ? "artifact.archived" : "folder.deleted",
        payload: { id }, principal: { kind: "user", userId: ownerId } });
      const retiredAudit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId,
        operationKey: `projection:${retired.id}`, kind: "audit" } });
      events.push({ audience: resource.audience, commandId: retired.id, auditId: retiredAudit.id });
    }
    const now = Math.floor(Date.now() / 1000);
    for (const tool of ["brain_state_diff", "brain_get_timeline"] as const) {
      for (const userId of [ownerId, readerId]) {
        const claims = { sub: userId, tenant_id: tenantId,
          roles: [userId === ownerId ? "owner" : "member"], scopes: ["brain.read"],
          iat: now, exp: now + 3600, jti: `${tool}-${userId}-${suffix}` };
        const input = tool === "brain_state_diff"
          ? { tenantId, scope: orgScope, fromVersion: `org:${tenantId}:v0`,
              toVersion: `org:${tenantId}:v6` }
          : { tenantId, target: "historicalprobe", limit: 30 };
        const output = JSON.stringify((await dispatchToolCall({ tool, input }, undefined, { claims })).output);
        for (const event of events) {
          if (tool === "brain_state_diff" && event.audience === "private") continue;
          const id = tool === "brain_state_diff" ? event.auditId : event.commandId;
          if (event.audience === "org" || userId === ownerId) expect(output).toContain(id);
          else expect(output).not.toContain(id);
        }
      }
    }
  });
  it("does not expose a denied fact through timeline, resume, handoff, or diff events", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const tenantId = `resource-event-acl-${suffix}`;
    const ownerId = `owner-${suffix}`;
    const readerId = `reader-${suffix}`;
    const secretFactId = `secret-fact-${suffix}`;
    const publicFactId = `public-fact-${suffix}`;
    const secretEventId = `secret-event-${suffix}`;
    const publicEventId = `public-event-${suffix}`;
    const unlinkedEventId = `unlinked-event-${suffix}`;
    const scope = { scopeType: "org" as const, scopeId: tenantId };
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: readerId, tenant_id: tenantId, roles: ["member"],
      scopes: ["brain.read"], iat: now, exp: now + 3600, jti: `resource-event-acl-${suffix}` };
    const call = (tool: "brain_get_timeline" | "brain_search" | "brain_resume_state" | "brain_handoff_state" | "brain_state_diff", input: Record<string, unknown> = {}) =>
      dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims });

    await prisma.tenant.create({ data: { id: tenantId, name: "Resource event ACL fixture" } });
    await prisma.user.createMany({ data: [
      { id: ownerId, email: `${ownerId}@test.local` },
      { id: readerId, email: `${readerId}@test.local` }
    ] });
    await prisma.userTenantMembership.createMany({ data: [
      { userId: ownerId, tenantId, role: "owner" },
      { userId: readerId, tenantId, role: "member" }
    ] });
    try {
      await prisma.fact.createMany({ data: [
        { id: secretFactId, tenantId, scopeType: "org", scopeId: tenantId,
          key: "secretprovider", valueJson: { value: "sensitive" }, storedBy: ownerId },
        { id: publicFactId, tenantId, scopeType: "org", scopeId: tenantId,
          key: "publicprovider", valueJson: { value: "shared" }, storedBy: ownerId }
      ] });
      for (const [id, factId, label] of [
        [secretEventId, secretFactId, "secretprovider"],
        [publicEventId, publicFactId, "publicprovider"]
      ]) {
        await prisma.eventLog.create({ data: {
          id, tenantId, scopeType: "org", scopeId: tenantId,
          eventType: "auto.brain_upsert_fact", actorId: ownerId,
          sourceType: "mcp.auto", sourceRef: "tool://brain_upsert_fact",
          payloadJson: { id: factId, label, summary: `upsert_fact: ${label}` },
          idempotencyKey: id
        } });
        await projectWorkingState({
          id, tenant_id: tenantId, scope_type: "org", scope_id: tenantId,
          project_id: null, workflow_id: null, entity_id: null,
          event_type: "auto.brain_upsert_fact", actor_id: ownerId,
          source_ref: "tool://brain_upsert_fact", payload_json: { id: factId, label }
        });
      }
      await prisma.eventLog.create({ data: {
        id: unlinkedEventId, tenantId, scopeType: "org", scopeId: tenantId,
        eventType: "progress.note", actorId: ownerId, sourceRef: "note://general",
        payloadJson: { summary: "unlinked progress" }, idempotencyKey: unlinkedEventId
      } });
      await projectWorkingState({
        id: unlinkedEventId, tenant_id: tenantId, scope_type: "org", scope_id: tenantId,
        project_id: null, workflow_id: null, entity_id: null,
        event_type: "progress.note", actor_id: ownerId,
        source_ref: "note://general", payload_json: { summary: "unlinked progress" }
      });
      await prisma.aclRule.create({ data: {
        id: `deny-${suffix}`, tenantId, resourceType: "fact", resourceId: secretFactId,
        subjectType: "principal", subjectId: readerId, effect: "deny"
      } });
      const deniedTimeline = (await call("brain_get_timeline", { target: "secretprovider", limit: 20 })).output;
      const timeline = (await call("brain_get_timeline", { target: "publicprovider", limit: 20 })).output;
      const unlinkedTimeline = (await call("brain_get_timeline", { target: "unlinked", limit: 20 })).output;
      const search = (await call("brain_search", { query: "secretprovider", limit: 20 })).output;
      const resume = (await call("brain_resume_state")).output;
      const handoff = (await call("brain_handoff_state")).output;
      const diff = (await call("brain_state_diff", {
        fromVersion: `org:${tenantId}:v0`, toVersion: `org:${tenantId}:v3`
      })).output;
      for (const output of [deniedTimeline, timeline, unlinkedTimeline, search, resume, handoff, diff]) {
        const result = JSON.stringify(output, (key, value) => key === "target" || key === "query" ? undefined : value);
        expect(result).not.toContain(secretEventId);
        expect(result).not.toContain("secretprovider");
      }
      expect(JSON.stringify(timeline)).toContain("publicprovider");
      expect(JSON.stringify(resume)).toContain(publicEventId);
      const publicAudit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", operationKey: `projection:${publicEventId}` } });
      const secretAudit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", operationKey: `projection:${secretEventId}` } });
      const unlinkedAudit = await prisma.eventLog.findFirstOrThrow({ where: { tenantId, kind: "audit", sourceRef: `event://${unlinkedEventId}` } });
      expect(secretAudit).toMatchObject({ resourceType: "fact", resourceId: secretFactId });
      expect(JSON.stringify(diff)).toContain(publicAudit.id);
      expect(JSON.stringify(diff)).not.toContain(secretAudit.id);
      expect(JSON.stringify(unlinkedTimeline)).toContain(unlinkedEventId);
      expect(JSON.stringify(resume)).toContain(unlinkedEventId);
      expect(JSON.stringify(diff)).toContain(unlinkedAudit.id);
    } finally {
      await prisma.aclRule.deleteMany({ where: { tenantId } });
      await prisma.packetTrace.deleteMany({ where: { tenantId } });
      await prisma.workingState.deleteMany({ where: { tenantId } });
      await prisma.eventLog.deleteMany({ where: { tenantId } });
      await prisma.fact.deleteMany({ where: { tenantId } });
      await prisma.userTenantMembership.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, readerId] } } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  }, 30_000);
});
