import { projectRemoteControlPipelineMetadata } from '@canopy/protocol/remote-control/shell';
import type { SyncedDesktopInventory } from '@/lib/desktop-inventory/synced-inventory-client';
import type { RemoteControlPipelineDescriptorEntity } from './remote-control-types';

export function syncedPipelineDescriptors(
  inventory: Pick<SyncedDesktopInventory, 'pipelines'> | null,
): RemoteControlPipelineDescriptorEntity[] {
  if (!inventory) return [];
  const descriptors: RemoteControlPipelineDescriptorEntity[] = [];
  for (const entry of inventory.pipelines) {
    for (const pipeline of entry.result.pipelines) {
      descriptors.push({
        localId: `${entry.worktreeLocalId}:${pipeline.pipelineId}`,
        pipelineId: pipeline.pipelineId,
        name: pipeline.name,
        workspaceLocalId: entry.workspaceLocalId,
        worktreeLocalId: entry.worktreeLocalId,
        ...(pipeline.description !== undefined
          ? { description: pipeline.description }
          : {}),
        ...(pipeline.source !== undefined ? { source: pipeline.source } : {}),
        ...(pipeline.origin !== undefined ? { origin: pipeline.origin } : {}),
        ...projectRemoteControlPipelineMetadata({
          shareScope: pipeline.shareScope,
          revision: pipeline.revision,
        }),
        ...(pipeline.triggerTypes !== undefined
          ? { triggerTypes: pipeline.triggerTypes }
          : {}),
        ...(pipeline.scopes !== undefined ? { scopes: pipeline.scopes } : {}),
        ...(pipeline.taskReadyInputs !== undefined
          ? { taskReadyInputs: pipeline.taskReadyInputs }
          : {}),
        ...(pipeline.planReadyInputs !== undefined
          ? { planReadyInputs: pipeline.planReadyInputs }
          : {}),
      });
    }
  }
  return descriptors;
}
