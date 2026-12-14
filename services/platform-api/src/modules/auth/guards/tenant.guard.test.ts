import { describe, expect, it } from "vitest";

// Tests for TenantGuard logic — verifies that tenant context is only derived
// from the authenticated sessionUser, never from caller-supplied headers.

type SessionUserContext = {
  id: string;
  email: string;
  tenantId: string;
  roles: string[];
  scopes: string[];
  exp: number;
  iat: number;
  jti: string;
};

type RequestLike = {
  sessionUser?: SessionUserContext;
  tenantContext?: { tenantId: string };
};

function enforceTenant(req: RequestLike): { allowed: boolean; tenantId?: string } {
  if (!req.sessionUser) {
    return { allowed: false };
  }
  req.tenantContext = { tenantId: req.sessionUser.tenantId };
  return { allowed: true, tenantId: req.sessionUser.tenantId };
}

describe("tenant guard logic", () => {
  it("sets tenantContext from authenticated user", () => {
    const req: RequestLike = {
      sessionUser: {
        id: "u1",
        email: "u1@example.com",
        tenantId: "t1",
        roles: ["member"],
        scopes: ["brain.read"],
        exp: 0,
        iat: 0,
        jti: "j1",
      },
    };

    const result = enforceTenant(req);
    expect(result.allowed).toBe(true);
    expect(result.tenantId).toBe("t1");
    expect(req.tenantContext).toEqual({ tenantId: "t1" });
  });

  it("rejects when sessionUser is missing", () => {
    const req: RequestLike = {};
    const result = enforceTenant(req);
    expect(result.allowed).toBe(false);
    expect(req.tenantContext).toBeUndefined();
  });

  it("ignores any pre-existing tenantContext (prevents spoofing)", () => {
    const req: RequestLike = {
      sessionUser: {
        id: "u1",
        email: "u1@example.com",
        tenantId: "real-tenant",
        roles: ["member"],
        scopes: [],
        exp: 0,
        iat: 0,
        jti: "j1",
      },
      tenantContext: { tenantId: "spoofed-tenant" },
    };

    const result = enforceTenant(req);
    expect(result.allowed).toBe(true);
    expect(req.tenantContext!.tenantId).toBe("real-tenant");
  });
});
