export type SessionUserContext = {
  id: string;
  email: string;
  tenantId: string;
  personalTenantId?: string;
  roles: string[];
  scopes: string[];
  exp: number;
  iat: number;
  jti: string;
  sessionId?: string;
};

export type TenantContext = {
  tenantId: string;
};

export type RequestWithAuthContext = {
  headers: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string>;
  ip?: string;
  sessionUser?: SessionUserContext;
  tenantContext?: TenantContext;
};
