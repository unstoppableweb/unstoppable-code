import type {
  RemoteControlChangedFileEntry,
  RemoteControlChangedFilesEntity,
  RemoteControlDiffSnapshotEntity,
  RemoteControlPrStatusEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

/**
 * Portal changed-files / diff selectors, relocated out of the (deleted)
 * `portal-diff-panel` when the web Code tab adopted the shared `@canopy/ui-app`
 * DiffViewer (CAN-746). Consumed by the activity rail's Changed Files section.
 */

export interface DiffGroups {
  uncommitted: RemoteControlChangedFileEntry[];
  committed: RemoteControlChangedFileEntry[];
  changedFiles?: RemoteControlChangedFilesEntity;
  prStatus?: RemoteControlPrStatusEntity;
  diffByFilePath: Record<string, RemoteControlDiffSnapshotEntity>;
}

export function selectDiffGroups(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string | undefined,
): DiffGroups {
  const changedFiles = worktreeLocalId
    ? state.changedFiles[worktreeLocalId]
    : undefined;
  const prStatus = worktreeLocalId
    ? state.prStatuses[worktreeLocalId]
    : undefined;
  // Derive `diffByFilePath` by filtering snapshots to the selected worktree,
  // then collapsing onto the relative `filePath`. The `diffSnapshots` map is
  // keyed by the composite cache key (worktreeLocalId + filePath + rangeLabel)
  // so a worktree-scoped panel must explicitly filter and re-key — otherwise
  // two worktrees that touch the same file would clobber each other's diff.
  const diffByFilePath: Record<string, (typeof state.diffSnapshots)[string]> =
    {};
  for (const snapshot of Object.values(state.diffSnapshots)) {
    if (worktreeLocalId && snapshot.worktreeLocalId !== worktreeLocalId) {
      continue;
    }
    const filePath = snapshot.filePath;
    if (!filePath) continue;
    const existing = diffByFilePath[filePath];
    // Prefer entries that already have a non-empty range label; otherwise
    // keep the first one we find for the file.
    if (
      !existing ||
      (existing.rangeLabel.length === 0 && snapshot.rangeLabel.length > 0)
    ) {
      diffByFilePath[filePath] = snapshot;
    }
  }
  return {
    uncommitted: changedFiles?.uncommitted ?? [],
    committed: changedFiles?.committed ?? [],
    changedFiles,
    prStatus,
    diffByFilePath,
  };
}
