import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";

describe("auth JWT logic", () => {
  it("signs a valid JWT with expected claims", () => {
    const userId = randomUUID();
    const tenantId = randomUUID();
    const token = jwt.sign(
      { sub: userId, tenant_id: tenantId, roles: ["owner"], scopes: ["brain.read", "brain.write"] },
      JWT_SECRET,
      { expiresIn: "7d" },
    );
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    expect(decoded.sub).toBe(userId);
    expect(decoded.tenant_id).toBe(tenantId);
    expect(decoded.roles).toEqual(["owner"]);
  });

  it("rejects expired tokens", () => {
    const token = jwt.sign({ sub: "u1", tenant_id: "t1", roles: [], scopes: [] }, JWT_SECRET, { expiresIn: "-1s" });
    expect(() => jwt.verify(token, JWT_SECRET)).toThrow();
  });

  it("rejects tokens with wrong secret", () => {
    const token = jwt.sign({ sub: "u1", tenant_id: "t1", roles: [], scopes: [] }, "wrong-secret");
    expect(() => jwt.verify(token, JWT_SECRET)).toThrow();
  });

  it("decodes claims correctly from a valid token", () => {
    const token = jwt.sign(
      { sub: "user-1", tenant_id: "tenant-1", roles: ["member"], scopes: ["brain.read"], jti: "jti-1" },
      JWT_SECRET,
      { expiresIn: "1h" },
    );
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    expect(decoded.sub).toBe("user-1");
    expect(decoded.tenant_id).toBe("tenant-1");
    expect(decoded.jti).toBe("jti-1");
    expect(typeof decoded.exp).toBe("number");
    expect(typeof decoded.iat).toBe("number");
  });
});
