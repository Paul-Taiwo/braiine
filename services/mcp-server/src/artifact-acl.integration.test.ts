import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@one-brain/ingest-service";
import { dispatchToolCall } from "./index.js";

beforeAll(() => {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  execSync("bash scripts/migrate_up.sh", { cwd: rootDir, stdio: "inherit", env: { ...process.env } });
}, 30_000);

const suffix = randomUUID().replaceAll("-", "");
const tenantId = `artifact-acl-${suffix}`;
const personalTenantId = `artifact-acl-personal-${suffix}`;
const userId = `user-${suffix}`;
const otherUserId = `other-${suffix}`;
const ids = {
  deniedDoc: `denied-doc-${suffix}`, visibleDoc: `visible-doc-${suffix}`,
  deniedSkill: `denied-skill-${suffix}`, skillFile: `skill-file-${suffix}`, docInDeniedSkill: `skill-doc-${suffix}`,
  openSkill: `open-skill-${suffix}`, deniedSubfolder: `denied-sub-${suffix}`, nestedFile: `nested-file-${suffix}`,
  hiddenSkillMdSkill: `hidden-md-skill-${suffix}`, hiddenSkillMd: `hidden-md-${suffix}`,
  personalSkill: `personal-skill-${suffix}`,
  privateMdSkill: `private-md-skill-${suffix}`, privateSkillMd: `private-md-${suffix}`,
  othersSkill: `others-skill-${suffix}`, othersFile: `others-file-${suffix}`, olderSkill: `older-skill-${suffix}`
};
const newerDeniedSkills = Array.from({ length: 100 }, (_, n) => `newer-denied-skill-${n}-${suffix}`);
const newerDenied = [1, 2, 3].map((n) => `newer-denied-${n}-${suffix}`);
const scope = { scopeType: "org" as const, scopeId: tenantId };

async function call(tool: string, input: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const result = await dispatchToolCall({ tool, input: { tenantId, scope, ...input } }, undefined, { claims: {
    sub: userId, tenant_id: tenantId, personal_tenant_id: personalTenantId, roles: ["owner"], scopes: ["brain.read"],
    iat: now, exp: now + 3600, jti: `artifact-acl-${randomUUID()}`
  } });
  return result.output as Record<string, unknown>;
}

async function failure(promise: Promise<unknown>): Promise<string | null> {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await promise;
    return null;
  } catch {
    const cause = logged.mock.calls.at(-1)?.[1] as { code?: string } | undefined;
    return cause?.code ?? "UNEXPECTED";
  } finally {
    logged.mockRestore();
  }
}

beforeAll(async () => {
  await prisma.tenant.createMany({ data: [
    { id: tenantId, name: "Artifact ACL fixture" },
    { id: personalTenantId, name: "Artifact ACL personal", isPersonal: true }
  ] });
  await prisma.user.createMany({ data: [
    { id: userId, email: `${userId}@test.local` }, { id: otherUserId, email: `${otherUserId}@test.local` }
  ] });
  await prisma.userTenantMembership.createMany({ data: [
    { userId, tenantId, role: "owner" }, { userId, tenantId: personalTenantId, role: "owner" },
    { userId: otherUserId, tenantId, role: "member" }
  ] });
  const folder = (id: string, name: string, parentId: string | null = null, tenant = tenantId) => ({
    id, tenantId: tenant, name, folderKind: "skills", parentId,
    scopeType: tenant === tenantId ? "org" : "individual", scopeId: tenant === tenantId ? tenantId : userId, createdBy: userId
  });
  for (const row of [folder(ids.deniedSkill, "denied skill"), folder(ids.openSkill, "open skill"),
    folder(ids.deniedSubfolder, "private", ids.openSkill), folder(ids.hiddenSkillMdSkill, "hidden md skill"),
    folder(ids.personalSkill, "personal skill", null, personalTenantId), folder(ids.privateMdSkill, "private md skill"),
    { ...folder(ids.othersSkill, "others skill"), scopeType: "individual", scopeId: otherUserId, createdBy: otherUserId }]) {
    await prisma.knowledgeFolder.create({ data: row });
  }
  await prisma.knowledgeFolder.create({ data: { ...folder(ids.olderSkill, "older skill"), updatedAt: new Date("2025-01-01T00:00:00Z") } });
  await prisma.knowledgeFolder.createMany({ data: newerDeniedSkills.map((id) => folder(id, `denied ${id}`)) });
  const artifact = (id: string, name: string, folderId: string | null = null, path: string | null = null,
    createdAt = new Date("2026-01-01T00:00:00Z")) => ({
    id, tenantId, name, path, artifactType: folderId ? "skill" : "doc", mimeType: "text/markdown",
    storageKey: `artifact-acl/${id}`, visibility: "org", scopeType: "org", scopeId: tenantId, folderId, createdAt
  });
  await prisma.artifact.createMany({ data: [
    artifact(ids.deniedDoc, "denied doc"), artifact(ids.visibleDoc, "visible doc"),
    ...newerDenied.map((id) => artifact(id, "newer denied doc", null, null, new Date("2026-06-01T00:00:00Z"))),
    artifact(ids.skillFile, "SKILL.md", ids.deniedSkill, "SKILL.md"),
    artifact(ids.docInDeniedSkill, "notes.md", ids.deniedSkill, "notes.md"),
    artifact(ids.nestedFile, "nested.md", ids.deniedSubfolder),
    artifact(ids.hiddenSkillMd, "SKILL.md", ids.hiddenSkillMdSkill, "SKILL.md"),
    { ...artifact(ids.privateSkillMd, "SKILL.md", ids.privateMdSkill, "SKILL.md"), visibility: "private", storedBy: otherUserId },
    artifact(ids.othersFile, "notes.md", ids.othersSkill, "notes.md")
  ] });
  const deny = (resourceType: string, resourceId: string, tenant = tenantId) => ({
    id: `acl-${resourceId}`, tenantId: tenant, resourceType, resourceId,
    subjectType: "principal", subjectId: userId, effect: "deny"
  });
  await prisma.aclRule.createMany({ data: [
    deny("artifact", ids.deniedDoc), ...newerDenied.map((id) => deny("artifact", id)),
    deny("folder", ids.deniedSkill), deny("folder", ids.deniedSubfolder), deny("artifact", ids.hiddenSkillMd),
    deny("folder", ids.personalSkill, personalTenantId),
    ...newerDeniedSkills.map((id) => deny("folder", id))
  ] });
});

afterAll(async () => {
  const tenants = { tenantId: { in: [tenantId, personalTenantId] } };
  await prisma.aclRule.deleteMany({ where: tenants });
  await prisma.packetTrace.deleteMany({ where: tenants });
  await prisma.eventLog.deleteMany({ where: tenants });
  await prisma.artifact.deleteMany({ where: tenants });
  await prisma.knowledgeFolder.deleteMany({ where: tenants });
  await prisma.userTenantMembership.deleteMany({ where: tenants });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
  await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, personalTenantId] } } });
});

describe("artifact and skill tools respect deny rules", () => {
  it("lists only artifacts the caller may see, without denied rows using up the limit", async () => {
    const listed = (await call("brain_artifact_list", { type: "doc", limit: 1 })).artifacts as Array<{ id: string }>;
    expect(listed.map((a) => a.id)).toEqual([ids.visibleDoc]);
  });

  it("leaves denied skills out of the skill list, in either workspace", async () => {
    const skills = (await call("brain_skills_available")).skills as Array<{ id: string; hasSkillMd: boolean }>;
    const byId = new Map(skills.map((skill) => [skill.id, skill]));
    expect(byId.has(ids.deniedSkill)).toBe(false);
    expect(byId.has(ids.personalSkill)).toBe(false);
    expect(byId.get(ids.hiddenSkillMdSkill)?.hasSkillMd).toBe(false);
    expect(byId.get(ids.privateMdSkill)?.hasSkillMd).toBe(false);
    expect(byId.has(ids.othersSkill)).toBe(false);
    expect(byId.has(ids.olderSkill)).toBe(true);
  });

  it("fails a denied artifact, skill or nested file exactly like a missing one", async () => {
    const missing = `missing-${suffix}`;
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["brain_artifact_read", { artifactId: ids.deniedDoc }, { artifactId: missing }],
      ["brain_artifact_read", { artifactId: ids.docInDeniedSkill }, { artifactId: missing }],
      ["brain_artifact_read", { artifactId: ids.nestedFile }, { artifactId: missing }],
      ["brain_skill_read", { skillId: ids.deniedSkill }, { skillId: missing }],
      ["brain_skill_file", { skillId: ids.deniedSkill, path: "notes.md" }, { skillId: missing, path: "notes.md" }],
      ["brain_skill_file", { skillId: ids.openSkill, path: "private/nested.md" }, { skillId: ids.openSkill, path: "private/absent.md" }],
      ["brain_skill_file", { skillId: ids.othersSkill, path: "notes.md" }, { skillId: missing, path: "notes.md" }]
    ];
    for (const [tool, denied, absent] of cases) {
      expect(await failure(call(tool, denied))).toBe("NOT_FOUND");
      expect(await failure(call(tool, absent))).toBe("NOT_FOUND");
    }
  });

  it("treats a denied SKILL.md as a skill without one", async () => {
    expect(await failure(call("brain_skill_read", { skillId: ids.hiddenSkillMdSkill }))).toBe("SKILL_INVALID");
    expect(await failure(call("brain_skill_read", { skillId: ids.privateMdSkill }))).toBe("SKILL_INVALID");
    expect(await failure(call("brain_skill_read", { skillId: ids.openSkill }))).toBe("SKILL_INVALID");
  });
});
