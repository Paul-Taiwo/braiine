import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bootstrapConventions } from "@one-brain/continuity-writes";
import { ensureTenant, prisma } from "./db.js";

describe.skipIf(!process.env.DATABASE_URL)("tenant setup durability", () => {
  it("rolls back partial setup and seeds all starter conventions on retry", async () => {
    const tenantId = `tenant-setup-${randomUUID()}`;
    await expect(bootstrapConventions(tenantId, {
      afterTenantCreated: () => { throw new Error("TEST_FAIL_AFTER_TENANT_INSERT"); }
    })).rejects.toThrow("TEST_FAIL_AFTER_TENANT_INSERT");
    expect(await prisma.tenant.findUnique({ where: { id: tenantId } })).toBeNull();
    expect(await prisma.convention.count({ where: { tenantId } })).toBe(0);

    await ensureTenant(tenantId);
    await ensureTenant(tenantId);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    expect(tenant).not.toBeNull();
    const conventions = await prisma.convention.findMany({
      where: { tenantId }, select: { key: true, source: true }, orderBy: { key: "asc" }
    });
    expect(conventions).toEqual([
      { key: "facts.store_outcomes", source: "system" },
      { key: "handoff.always_store", source: "system" },
      { key: "resume.call_first", source: "system" }
    ]);
  }, 180_000);
});
