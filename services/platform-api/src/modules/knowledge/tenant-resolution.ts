export function resolveTenantIds(
  workspaceTenantId: string,
  personalTenantId?: string | null,
): string[] {
  if (personalTenantId && personalTenantId !== workspaceTenantId) {
    return [workspaceTenantId, personalTenantId];
  }
  return [workspaceTenantId];
}

export function resolveWriteTenantId(
  workspaceTenantId: string,
  personalTenantId: string | null | undefined,
  scopeType: string,
): string {
  if (scopeType === 'individual' && personalTenantId) {
    return personalTenantId;
  }
  return workspaceTenantId;
}

export function classifyTenantOrigin(
  itemTenantId: string,
  personalTenantId: string | null | undefined,
): 'personal' | 'org' {
  if (personalTenantId && itemTenantId === personalTenantId) {
    return 'personal';
  }
  return 'org';
}
