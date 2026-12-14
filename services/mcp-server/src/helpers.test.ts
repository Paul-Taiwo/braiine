import { describe, expect, it } from "vitest";
import { coerceIdentity } from "./helpers.js";
import { McpToolError } from "./types.js";

const claims = {
  sub: "actor-a",
  tenant_id: "tenant-a",
  roles: ["owner"],
  scopes: ["brain.read", "brain.write"],
  iat: 1,
  exp: 4_000_000_000,
  jti: "test-jti"
};

describe("MCP identity coercion", () => {
  it.each(["asOf", "as_of"])("rejects unsupported %s instead of returning current state", (field) => {
    expect(() => coerceIdentity({ tenantId: "tenant-a", [field]: "2020-01-01T00:00:00Z" }, claims))
      .toThrowError(McpToolError);
    try {
      coerceIdentity({ [field]: "2020-01-01T00:00:00Z" }, claims);
    } catch (error) {
      expect(error).toMatchObject({ code: "AS_OF_UNSUPPORTED" });
    }
  });

  it("still binds a current-state read to the authenticated actor", () => {
    expect(coerceIdentity({ query: "billing", actorId: "actor-b" }, claims))
      .toMatchObject({ tenantId: "tenant-a", actorId: "actor-a", query: "billing" });
  });
});
