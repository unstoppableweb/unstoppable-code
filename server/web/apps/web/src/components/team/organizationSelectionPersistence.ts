export const PERSONAL_CONTEXT_SENTINEL = 'personal';

export function resolvePersistedWorkspaceContext(
  organizationIds: readonly string[],
  persistedOrganizationId: string | null,
): { kind: 'personal' } | { kind: 'organization'; organizationId: string } {
  if (
    persistedOrganizationId &&
    persistedOrganizationId !== PERSONAL_CONTEXT_SENTINEL &&
    organizationIds.includes(persistedOrganizationId)
  ) {
    return { kind: 'organization', organizationId: persistedOrganizationId };
  }
  return { kind: 'personal' };
}

export function readPersistedWorkspaceOrganizationId(
  accountId: number,
): string | null {
  try {
    return (
      window.sessionStorage.getItem(
        `canopy:workspace-context:selected:v1:${accountId}`,
      ) || null
    );
  } catch {
    return null;
  }
}

export function writePersistedWorkspaceOrganizationId(
  accountId: number,
  organizationId: string,
): void {
  try {
    window.sessionStorage.setItem(
      `canopy:workspace-context:selected:v1:${accountId}`,
      organizationId,
    );
  } catch {}
}
