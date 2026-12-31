import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageWriterPrincipal,
} from '../../storage';
import type { W5StorageTarget } from './storage-target';

export function isW5DaemonHostingRequired(): boolean {
  return (
    ['workspace_index', 'workspace_manifest', 'worktree_list'] as const
  ).every(
    (namespace) =>
      evaluateStorageWrite(namespace, 'daemon', STORAGE_OWNERSHIP).allowed,
  );
}

export type W5StorageAdmission = <T>(
  targets: readonly W5StorageTarget[],
  operation: () => Promise<T>,
) => Promise<T>;

export interface W5StorageBinding {
  workspaceIndex: W5StorageTarget;
  workspaceManifest: W5StorageTarget;
  worktreeList: W5StorageTarget;
  project: W5StorageTarget[];
  admit: W5StorageAdmission;
}

export function bindW5Storage(
  writer: StorageWriterPrincipal,
  admit: W5StorageAdmission,
): W5StorageBinding {
  const workspaceIndex: W5StorageTarget = {
    namespace: 'workspace_index',
    writer,
  };
  const workspaceManifest: W5StorageTarget = {
    namespace: 'workspace_manifest',
    writer,
  };
  const worktreeList: W5StorageTarget = { namespace: 'worktree_list', writer };
  return {
    workspaceIndex,
    workspaceManifest,
    worktreeList,
    project: [workspaceIndex, workspaceManifest, worktreeList],
    admit,
  };
}
