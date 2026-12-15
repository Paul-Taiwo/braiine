import { z } from "zod";

export const ClaimsSchema = z.object({
  sub: z.string(),
  tenant_id: z.string(),
  personal_tenant_id: z.string().optional(),
  client_id: z.string().optional(),
  session_id: z.string().optional(),
  roles: z.array(z.string()),
  scopes: z.array(z.string()),
  exp: z.number(),
  iat: z.number(),
  jti: z.string()
});

export const SessionUserDtoSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  roles: z.array(z.string()).default([])
});

export const SessionTenantDtoSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  plan: z.string().nullable()
});

export const SessionDtoSchema = z.object({
  authenticated: z.boolean(),
  user: SessionUserDtoSchema.nullable(),
  tenant: SessionTenantDtoSchema.nullable(),
  subscription: z.object({
    status: z.string(),
    currentPeriodEnd: z.string().nullable(),
  }).nullable(),
  usage: z.object({
    current: z.number(),
    limit: z.number().nullable(),
  }).nullable(),
  personalTenantId: z.string().nullable().optional(),
  issuedAt: z.string().nullable(),
  expiresAt: z.string().nullable()
});

export const WorkspaceListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  plan: z.string(),
  isPersonal: z.boolean(),
});

export type Claims = z.infer<typeof ClaimsSchema>;
export type SessionUserDto = z.infer<typeof SessionUserDtoSchema>;
export type SessionTenantDto = z.infer<typeof SessionTenantDtoSchema>;
export type SessionDto = z.infer<typeof SessionDtoSchema>;
export type WorkspaceListItem = z.infer<typeof WorkspaceListItemSchema>;
