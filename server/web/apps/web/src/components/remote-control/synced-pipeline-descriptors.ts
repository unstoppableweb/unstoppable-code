/**
 * Synced per-worktree pipeline documents → shell pipeline descriptors
 * (CAN-2830). Mirrors the desktop's `pipelineToRemoteControlEntity` so a synced
 * descriptor carries the same `localId` (`${worktreeLocalId}:${pipelineId}`)
 * as the live `pipeline` cached entity for that worktree. The merge in
 * `listPipelinesForTarget` adds workspace and worktree scope when deduplicating,
 * with the live row winning.
 */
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
        // The origin drives the picker's badge and filter tabs (CAN-3019).
        // Absent from a desktop that predates the field; the renderer's own
        // fallback reads that as a project pipeline.
        ...(pipeline.origin !== undefined ? { origin: pipeline.origin } : {}),
        // The audience badge of a local row the author shared; the desktop
        // already left the share itself out of this document. Narrowed like
        // the live descriptor, so an unknown value is dropped.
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
