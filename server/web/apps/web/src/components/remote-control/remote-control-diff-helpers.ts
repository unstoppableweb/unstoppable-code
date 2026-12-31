import type {
  RemoteControlChangedFileEntry,
  RemoteControlChangedFilesEntity,
  RemoteControlDiffSnapshotEntity,
  RemoteControlPrStatusEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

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
  const diffByFilePath: Record<string, (typeof state.diffSnapshots)[string]> =
    {};
  for (const snapshot of Object.values(state.diffSnapshots)) {
    if (worktreeLocalId && snapshot.worktreeLocalId !== worktreeLocalId) {
      continue;
    }
    const filePath = snapshot.filePath;
    if (!filePath) continue;
    const existing = diffByFilePath[filePath];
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
