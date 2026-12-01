import type { RemoteControlWorkspaceEntity } from '@/components/remote-control/remote-control-types';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from './cloud-snapshot';

/**
 * The owner whose gateway and model policy scope a cloud model catalog
 * (CAN-3464): an owned workspace, or the organization that owns a shared one.
 * Neither means the account's own catalog.
 */
export interface CloudModelCatalogOwner {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

/**
 * The owner of the catalog a project's chats are offered: the project itself
 * when the account owns it, its organization when it is shared from one, and
 * the account's own catalog otherwise. `shared` is the project's row when it
 * is shared into the account, `null` when the account owns it.
 */
export function cloudModelCatalogOwnerOf(
  workspaceLocalId: string | undefined,
  shared: Pick<RemoteControlWorkspaceEntity, 'owner'> | null,
): CloudModelCatalogOwner {
  if (workspaceLocalId === undefined || !isCloudLocalId(workspaceLocalId))
    return {};
  if (shared === null)
    return { workspaceId: cloudExternalIdOf(workspaceLocalId) };
  return shared.owner?.type === 'cloud-organization'
    ? { organizationId: shared.owner.organizationId }
    : {};
}

/** The two name the same owner, and so the same catalog. */
export function isSameCloudModelCatalogOwner(
  a: CloudModelCatalogOwner,
  b: CloudModelCatalogOwner,
): boolean {
  return (
    a.workspaceId === b.workspaceId && a.organizationId === b.organizationId
  );
}
