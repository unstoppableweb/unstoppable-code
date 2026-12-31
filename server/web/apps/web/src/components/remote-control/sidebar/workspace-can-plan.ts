import { resolveWorkspaceLayout } from '@canopy/protocol/remote-control/shell';
import { isActivitySectionVisibleForTarget } from '@canopy/app-state';
import { cloudActivitySectionIdsFor } from '@/lib/canopy-client/cloud-activity-sections';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import type { RemoteControlWorkspaceEntity } from '@/components/remote-control/remote-control-types';

export function workspacesCanPlan(
  workspaces: readonly RemoteControlWorkspaceEntity[],
): boolean {
  return workspaces.some(
    (workspace) =>
      resolveWorkspaceLayout(workspace) === 'tree' &&
      isActivitySectionVisibleForTarget('plans', workspace.type, {
        activitySectionIds: isCloudLocalId(workspace.localId)
          ? cloudActivitySectionIdsFor(workspace.type)
          : undefined,
      }),
  );
}
