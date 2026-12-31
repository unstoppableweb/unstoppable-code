import type { RemoteControlWorkspaceEntity } from '@/components/remote-control/remote-control-types';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from './cloud-snapshot';

export interface CloudModelCatalogOwner {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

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

export function isSameCloudModelCatalogOwner(
  a: CloudModelCatalogOwner,
  b: CloudModelCatalogOwner,
): boolean {
  return (
    a.workspaceId === b.workspaceId && a.organizationId === b.organizationId
  );
}
