/**
 * Tab-scoped persistence for the Personal/organization context picker
 * (CAN-2953). The selection lives in `sessionStorage`, partitioned by the
 * signed-in account, and is validated against the viewer's current memberships
 * before use: a stale or unknown id resolves to Personal, never to another
 * organization.
 *
 * Nothing here remembers a "last viewed" organization across tabs or picks a
 * default one (CAN-3465). `/organization/{id}` pages name their organization in
 * the URL.
 */

/** Sentinel stored as the picker selection for the Personal context. */
export const PERSONAL_CONTEXT_SENTINEL = 'personal';

/**
 * Resolve the tab's Personal/organization context from the persisted
 * organization selection (CAN-2953): the stored id when it is still one of
 * the viewer's memberships, otherwise Personal.
 */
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

/** Tab-scoped picker selection, partitioned by the authenticated account. */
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
  } catch {
    // Persistence is optional in privacy-restricted browsers.
  }
}
