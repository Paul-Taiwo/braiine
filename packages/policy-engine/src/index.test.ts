import { describe, expect, it } from "vitest";
import { DefaultPolicyEngine } from "./index.js";

describe("DefaultPolicyEngine", () => {
  const engine = new DefaultPolicyEngine();

  it("allows when identity + scopes are valid", () => {
    const result = engine.check({
      actorId: "u1",
      tenantId: "t1",
      action: "brain.context_packet",
      resource: "tenant:t1",
      requiredScopes: ["brain.read"],
      actorScopes: ["brain.read", "brain.write"]
    });

    expect(result.allowed).toBe(true);
    expect(result.reason).toBe("allow");
  });

  it("denies when required scope is missing", () => {
    const result = engine.check({
      actorId: "u1",
      tenantId: "t1",
      action: "brain.context_packet",
      resource: "tenant:t1",
      requiredScopes: ["brain.read"],
      actorScopes: ["brain.write"]
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("deny_missing_scope");
  });
});
