import type { CanopyClient } from '@canopy/app-core';
import type { SharedMultiRepoCreationStatus } from '@canopy/protocol/org-projects';
import type { RemoteControlWorkspaceEntity } from './remote-control-types';

export interface SharedDestinationProjection {
  client: CanopyClient | null | undefined;
  sessionId: string;
  available: boolean;
  workspaces: readonly RemoteControlWorkspaceEntity[];
}

/** Command acknowledgement can precede the overview delta that contains the binding. */
export async function waitForSharedMultiRepoDestination(
  read: () => SharedDestinationProjection,
  target: Pick<SharedDestinationProjection, 'client' | 'sessionId'>,
  status: SharedMultiRepoCreationStatus,
): Promise<RemoteControlWorkspaceEntity> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const projection = read();
    if (
      !projection.available ||
      projection.client !== target.client ||
      projection.sessionId !== target.sessionId
    )
      throw new Error(
        'Reconnect to the desktop where this project was set up.',
      );
    const destination = projection.workspaces.find(
      (item) =>
        item.owner?.type === 'organization' &&
        item.owner.projectId === status.projectId &&
        item.owner.organizationId === status.organizationId,
    );
    if (destination) return destination;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    'Your project is ready. Open it from Projects after it syncs.',
  );
}
