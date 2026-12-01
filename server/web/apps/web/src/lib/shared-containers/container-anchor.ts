export interface ContainerAnchorSource {
  organizationId: number | null;
  ownerUser: { externalId: string };
  ownerMembership?: {
    organization: { externalId: string };
  } | null;
}

/**
 * Stable artifact/storage namespace. Organization-owned containers preserve
 * their historical UUID byte-for-byte; personal containers use the owner's
 * immutable external identity.
 */
export function containerAnchorKey(container: ContainerAnchorSource): string {
  if (container.organizationId !== null) {
    const organizationId = container.ownerMembership?.organization.externalId;
    if (!organizationId) {
      throw new Error('Organization-owned shared container has no membership');
    }
    return organizationId.toLowerCase();
  }
  return `personal:${container.ownerUser.externalId.toLowerCase()}`;
}
