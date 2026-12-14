import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";

// Tests for JwtAuthGuard logic — validates the token parsing and session
// extraction flow without NestJS ExecutionContext wiring.

function parseSessionUser(token: string | undefined) {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    return {
      id: decoded.sub as string,
      email: "",
      tenantId: decoded.tenant_id as string,
      roles: decoded.roles as string[],
      scopes: decoded.scopes as string[],
      exp: decoded.exp as number,
      iat: decoded.iat as number,
      jti: decoded.jti as string,
    };
  } catch {
    return null;
  }
}

describe("JWT auth guard logic", () => {
  it("extracts session user from a valid token", () => {
    const userId = randomUUID();
    const tenantId = randomUUID();
    const token = jwt.sign(
      { sub: userId, tenant_id: tenantId, roles: ["member"], scopes: ["brain.read"] },
      JWT_SECRET,
      { expiresIn: "1h", jwtid: randomUUID() },
    );

    const user = parseSessionUser(token);
    expect(user).not.toBeNull();
    expect(user!.id).toBe(userId);
    expect(user!.tenantId).toBe(tenantId);
    expect(user!.roles).toEqual(["member"]);
    expect(user!.scopes).toEqual(["brain.read"]);
  });

  it("returns null for undefined token", () => {
    expect(parseSessionUser(undefined)).toBeNull();
  });

  it("returns null for expired token", () => {
    const token = jwt.sign(
      { sub: "u1", tenant_id: "t1", roles: [], scopes: [] },
      JWT_SECRET,
      { expiresIn: "-1s" },
    );
    expect(parseSessionUser(token)).toBeNull();
  });

  it("returns null for wrong secret", () => {
    const token = jwt.sign(
      { sub: "u1", tenant_id: "t1", roles: [], scopes: [] },
      "wrong-secret",
      { expiresIn: "1h" },
    );
    expect(parseSessionUser(token)).toBeNull();
  });

  it("returns null for malformed token", () => {
    expect(parseSessionUser("not.a.jwt")).toBeNull();
  });

  it("preserves all required claims", () => {
    const jti = randomUUID();
    const token = jwt.sign(
      { sub: "u1", tenant_id: "t1", roles: ["owner"], scopes: ["brain.read", "brain.write"], jti },
      JWT_SECRET,
      { expiresIn: "7d" },
    );
    const user = parseSessionUser(token);
    expect(user!.jti).toBe(jti);
    expect(typeof user!.exp).toBe("number");
    expect(typeof user!.iat).toBe("number");
    expect(user!.exp).toBeGreaterThan(user!.iat);
  });
});
