import { resolveWorkspaceLayout } from '@canopy/protocol/remote-control/shell';
import { isActivitySectionVisibleForTarget } from '@canopy/app-state';
import { cloudActivitySectionIdsFor } from '@/lib/canopy-client/cloud-activity-sections';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import type { RemoteControlWorkspaceEntity } from '@/components/remote-control/remote-control-types';

/**
 * Whether any project can plan: its layout holds tasks, and the Plans section
 * is one its client implements. This is the shared activity-section question
 * (`isActivitySectionVisibleForTarget`), so planning controls and the Plans
 * card never disagree.
 *
 * The sidebar's data layer holds shell rows, not a client, so it routes a row
 * the way the composite client does: by id namespace. A cloud project reports
 * the allowlist its adapter derives from the project's type; every other row
 * (Remote Control) reports none and keeps what its type shows.
 */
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
