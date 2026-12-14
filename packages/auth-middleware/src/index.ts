import jwt from "jsonwebtoken";
import { ClaimsSchema, type Claims } from "@one-brain/contracts";

export type RequestLike = {
  headers: Record<string, string | undefined>;
  params?: Record<string, string | undefined>;
  auth?: Claims;
};

export class AuthError extends Error {
  constructor(message: string, public code: string, public status: number) {
    super(message);
  }
}

export function verifyJwt(token: string, secret: string): Claims {
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ["HS256"], clockTolerance: 5 });
    return ClaimsSchema.parse(decoded);
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new AuthError("Token expired", "TOKEN_EXPIRED", 401);
    }
    throw new AuthError("Invalid token", "UNAUTHORIZED_SCOPE", 401);
  }
}

/** Claim payload accepted by `signClaims` — superset of the runtime Claims type. */
export type SignableClaims = {
  sub: string;
  tenant_id: string;
  personal_tenant_id?: string;
  client_id?: string;
  session_id?: string;
  roles: string[];
  scopes: readonly string[] | string[];
};

/**
 * Sign a JWT with the given claim payload. The single source of truth for
 * minting tokens — keeps `jsonwebtoken` as a dependency of one package and
 * lets every service mint via the same helper.
 */
export function signClaims(payload: SignableClaims, secret: string, options: { expiresIn: string | number; jti?: string }): string {
  return jwt.sign(
    {
      sub: payload.sub,
      tenant_id: payload.tenant_id,
      personal_tenant_id: payload.personal_tenant_id,
      client_id: payload.client_id,
      session_id: payload.session_id,
      roles: payload.roles,
      scopes: [...payload.scopes],
    },
    secret,
    { expiresIn: options.expiresIn, jwtid: options.jti } as jwt.SignOptions,
  );
}

export function authenticate(req: RequestLike, secret: string): RequestLike {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    throw new AuthError("Missing bearer token", "UNAUTHORIZED_SCOPE", 401);
  }
  const token = authHeader.slice("Bearer ".length);
  req.auth = verifyJwt(token, secret);
  return req;
}

export function enforceTenantBinding(req: RequestLike, tenantFromRoute?: string): void {
  if (!req.auth) throw new AuthError("No auth context", "UNAUTHORIZED_SCOPE", 401);
  if (tenantFromRoute && tenantFromRoute !== req.auth.tenant_id) {
    throw new AuthError("Tenant mismatch", "TENANT_MISMATCH", 403);
  }
}

export function requireScope(req: RequestLike, scope: string): void {
  if (!req.auth?.scopes.includes(scope)) {
    throw new AuthError(`Missing scope ${scope}`, "UNAUTHORIZED_SCOPE", 403);
  }
}
