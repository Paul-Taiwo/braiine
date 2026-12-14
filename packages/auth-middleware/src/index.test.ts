import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { AuthError, authenticate, enforceTenantBinding, requireScope } from "./index.js";

function signToken(overrides: Partial<Record<string, unknown>> = {}): string {
  return jwt.sign(
    {
      sub: "user-1",
      tenant_id: "tenant-1",
      roles: ["member"],
      scopes: ["brain.read"],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: "jti-1",
      ...overrides
    },
    "dev-secret"
  );
}

describe("auth middleware", () => {
  it("accepts valid token and enforces tenant + scope", () => {
    const token = signToken();

    const req = authenticate({ headers: { authorization: `Bearer ${token}` } }, "dev-secret");
    enforceTenantBinding(req, "tenant-1");
    requireScope(req, "brain.read");
    expect(req.auth?.sub).toBe("user-1");
  });

  it("rejects invalid token", () => {
    expect(() => authenticate({ headers: { authorization: "Bearer not-a-jwt" } }, "dev-secret")).toThrow();
  });

  it("rejects tenant mismatch", () => {
    const token = signToken({ tenant_id: "tenant-2" });
    const req = authenticate({ headers: { authorization: `Bearer ${token}` } }, "dev-secret");

    expect(() => enforceTenantBinding(req, "tenant-1")).toThrowError(AuthError);
    expect(() => enforceTenantBinding(req, "tenant-1")).toThrowError(/Tenant mismatch/);
  });

  it("rejects missing scope", () => {
    const token = signToken({ scopes: ["brain.write"] });
    const req = authenticate({ headers: { authorization: `Bearer ${token}` } }, "dev-secret");

    expect(() => requireScope(req, "brain.read")).toThrowError(AuthError);
    expect(() => requireScope(req, "brain.read")).toThrowError(/Missing scope/);
  });
});
